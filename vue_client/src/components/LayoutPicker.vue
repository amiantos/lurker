<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  One sample card per message layout this screen can draw, in the live theme.
  The samples are drawn here, not by MessageList, which would render the user's
  current layout in every card.
-->

<template>
  <div class="layout-picker" role="radiogroup" aria-label="Message layout">
    <div class="looks" :class="{ three: choices.length === 3 }">
      <button
        v-for="choice in choices"
        :key="choice"
        type="button"
        role="radio"
        class="look"
        :class="[choice, { on: choice === modelValue }]"
        :aria-checked="choice === modelValue"
        :disabled="disabled"
        @click="emit('update:modelValue', choice)"
      >
        <span class="sample" :class="choice" aria-hidden="true">
          <template v-if="choice === 'traditional'">
            <span v-for="(row, i) in ROWS" :key="i" class="row">
              <span class="time">{{ time(row.at, 'look.buffer.time_format') }}</span>
              <span class="nick" :style="{ color: nicks.color(row.nick) ?? undefined }">{{
                row.nick
              }}</span>
              <span class="text">{{ row.text }}</span>
            </span>
          </template>
          <template v-else>
            <span v-for="(run, i) in RUNS" :key="i" class="run">
              <NickAvatar v-if="choice === 'modern-avatars'" class="tile" :nick="run.nick" plain />
              <span class="lines">
                <span class="head">
                  <span class="nick" :style="{ color: nicks.color(run.nick) ?? undefined }">{{
                    run.nick
                  }}</span>
                  <span class="time">{{ time(run.at, 'look.buffer.time_format_modern') }}</span>
                </span>
                <span v-for="(text, j) in run.texts" :key="j" class="text">{{ text }}</span>
              </span>
            </span>
          </template>
        </span>
        <span class="name">{{ labelFor(choice) }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import NickAvatar from './messages/NickAvatar.vue';
import { useNickColors } from '../composables/useNickColors.js';
import { useSettingsStore } from '../stores/settings.js';
import { formatTimestamp } from '../utils/timestamp.js';
import { useViewport } from '../composables/useViewport.js';
import { LAYOUT_CHOICE_LABELS, layoutChoices, type LayoutChoice } from '../lib/layoutChoice.js';

defineProps<{
  modelValue: LayoutChoice;
  disabled?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [choice: LayoutChoice] }>();

const nicks = useNickColors();
const settings = useSettingsStore();
const { isMobile } = useViewport();
const choices = computed(() => layoutChoices(isMobile.value));

// On a phone both looks are modern, so the cards say what differs.
function labelFor(choice: LayoutChoice): string {
  if (!isMobile.value) return LAYOUT_CHOICE_LABELS[choice];
  return choice === 'modern-avatars' ? 'With avatars' : 'Without avatars';
}

// One author speaks twice in a row, which is where the layouts differ most.
// Local times, so the cards read 12:01 in every timezone.
const RUNS = [
  {
    nick: 'amiantos',
    at: new Date(2026, 0, 1, 12, 1, 7),
    texts: ['seen the build?', 'hope you like it'],
  },
  { nick: 'relyimah', at: new Date(2026, 0, 1, 12, 2, 43), texts: ['nice, ship it'] },
];
// The grid uses one row per line, so it gets two more runs to fill the card.
// Lines in a run are stamped 24s apart: the grid hides a time that repeats the
// row above's (look.message.collapse_timestamps).
const GRID_RUNS = [
  ...RUNS,
  { nick: 'amiantos', at: new Date(2026, 0, 1, 12, 3, 18), texts: ['tagging it now'] },
  { nick: 'relyimah', at: new Date(2026, 0, 1, 12, 4, 2), texts: ['thanks!'] },
];
const ROWS = GRID_RUNS.flatMap((run) =>
  run.texts.map((text, i) => ({
    nick: run.nick,
    at: new Date(run.at.getTime() + i * 24_000),
    text,
  })),
);

// An empty format hides the time.
function time(at: Date, key: string): string {
  return formatTimestamp(at.toISOString(), String(settings.effective(key) ?? ''));
}
</script>

<style scoped>
/* The track's floor is just under half the row, so a phone's two cards fill
   the width side by side or stack. Three cards go across only when the
   container is wide enough for three names. */
.layout-picker {
  container-type: inline-size;
}
.looks {
  display: grid;
  grid-template-columns: repeat(
    auto-fit,
    minmax(min(100%, max(25ch, calc(50% - var(--space-6)))), 1fr)
  );
  gap: var(--space-6);
}
.looks.three {
  grid-template-columns: minmax(0, 1fr);
}
@container (min-width: 60ch) {
  .looks.three {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
.look {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-5);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  color: var(--fg-muted);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.look:hover:not(:disabled) {
  border-color: var(--fg-muted);
}
.look.on {
  border-color: var(--accent);
  color: var(--accent);
}
.look:disabled {
  cursor: default;
}
.name {
  text-align: center;
}
.look.on .name {
  font-weight: 600;
}

/* Each look below restates MessageList's rules for it in the same tokens; a
   change to how a layout is drawn there belongs here too. */
.sample {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: center;
  /* The shorter sample grows with the taller ones so the names stay aligned. */
  flex: 1;
  min-height: 9.5em;
  overflow: hidden;
  color: var(--fg);
  white-space: nowrap;
  pointer-events: none;
}
.sample .time {
  color: var(--fg-muted);
}
.sample .text {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Three across, the samples are drawn as miniatures and overflowing lines
   fade out instead of ending in an ellipsis. Hairlines are divided by --mini
   so they stay a pixel; the minimum nick column is dropped for lack of room. */
@container (min-width: 60ch) {
  .three .sample {
    --mini: 0.72;
    --nick-col-min: 0px;
    zoom: var(--mini);
    -webkit-mask-image: linear-gradient(to right, #000 85%, transparent);
    mask-image: linear-gradient(to right, #000 85%, transparent);
  }
  .three .sample .text {
    text-overflow: clip;
  }
}

/* The gaps are cell padding, not column-gap, so the separator down the text
   column's left edge is continuous from row to row. */
.sample.traditional {
  display: grid;
  grid-template-columns: max-content minmax(var(--nick-col-min, 0px), max-content) minmax(0, 1fr);
  align-content: center;
  column-gap: 0;
  line-height: 1.55;
}
.sample.traditional .row {
  display: contents;
}
.sample.traditional .time {
  padding-right: 1ch;
}
.sample.traditional .nick {
  justify-self: end;
  padding-right: 1ch;
}
.sample.traditional .text {
  position: relative;
  padding-left: 1ch;
}
.sample.traditional .text::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: calc(1px / var(--mini, 1));
  background: var(--border);
}

/* Modern, at the density the user set (#1186). */
.sample.modern,
.sample.modern-avatars {
  line-height: var(--modern-line-height);
}
.sample .run {
  position: relative;
  min-width: 0;
}
.sample .run + .run {
  margin-top: var(--modern-group-gap);
}
.sample .lines {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.sample .head {
  display: flex;
  align-items: baseline;
  gap: 0.75ch;
}
.sample.modern .text {
  padding-left: var(--modern-indent);
}

/* With avatars the gutter replaces the indent, and its hairline is drawn on
   the sample so it runs through the gaps between runs. */
.sample.modern-avatars {
  --avatar-size: min(2.7em, 2lh);
  --avatar-gutter: calc(var(--avatar-size) + var(--space-4));
}
.sample.modern-avatars::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: round(var(--avatar-gutter), 1px);
  width: calc(1px / var(--mini, 1));
  background: var(--border);
}
.sample.modern-avatars .run {
  padding-left: calc(var(--avatar-gutter) + var(--space-5));
}
.sample.modern-avatars .tile {
  position: absolute;
  left: 0;
  top: calc((2lh - var(--avatar-size)) / 2);
}
.sample.modern-avatars .nick {
  font-weight: 600;
}
@media (max-width: 768px) {
  .sample.modern-avatars {
    --avatar-size: min(2.25em, 2lh);
  }
}
</style>
