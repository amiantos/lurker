<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div v-if="groups.length" class="reaction-row">
    <button
      v-for="g in groups"
      :key="g.value"
      type="button"
      class="chip"
      :class="{ mine: g.mine }"
      :disabled="!chipWorks(g)"
      :title="chipTitle(g)"
      :aria-label="`${g.value}, ${g.nicks.length} (${g.nicks.join(', ')})`"
      :aria-pressed="g.mine"
      @click.stop="onChipClick(g)"
      @contextmenu.stop
    >
      <span class="value" dir="auto">{{ g.value }}</span
      ><span class="count">{{ g.nicks.length }}</span>
    </button>
    <button
      v-if="interactive"
      type="button"
      class="chip add"
      :disabled="!canAdd"
      title="React / see who reacted"
      aria-label="React / see who reacted"
      @click.stop="reactions.openPicker(message)"
    >
      <FaceSlightlySmilingPlusIcon />
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, watch } from 'vue';
import { useReactionsStore } from '../../stores/reactions.js';
import { tagSupport, useNetworksStore } from '../../stores/networks.js';
import { FaceSlightlySmilingPlusIcon } from '@lucide/vue';

const props = withDefaults(
  defineProps<{
    message: {
      id?: number | null;
      networkId: number;
      nick?: string;
      text?: string;
    };
    // False where the server refuses a reaction (reactionSendTarget): a notice,
    // an encrypted line.
    interactive?: boolean;
  }>(),
  { interactive: true },
);

const emit = defineEmits<{ measured: [] }>();

const reactions = useReactionsStore();
const networks = useNetworksStore();

const groups = computed(() => reactions.groupsFor(props.message.id));

// A live reaction can add or wrap the row, growing the line under a reader at
// the tail; `measured` after the DOM update lets the list re-pin. Only on
// change: a line that arrives with its reactions is measured with them.
watch(
  () => groups.value.map((g) => `${g.value}:${g.nicks.length}`).join('|'),
  async () => {
    await nextTick();
    emit('measured');
  },
);
// A network can accept +draft/react and still deny +draft/unreact (#1101).
function chipWorks(g: { value: string }): boolean {
  if (!props.interactive || props.message.id == null) return false;
  return reactions.canToggle(props.message.id, g.value, props.message.networkId);
}

const canAdd = computed(
  () =>
    props.interactive &&
    props.message.id != null &&
    tagSupport(networks.states[props.message.networkId]).react,
);

function chipTitle(g: { value: string; nicks: string[]; mine: boolean }): string {
  const who = `${g.nicks.join(', ')} reacted ${g.value}`;
  // Not on a down network, where every chip is disabled.
  return g.mine && !chipWorks(g) && networks.states[props.message.networkId]?.state === 'connected'
    ? `${who} — this network can't take a reaction back`
    : who;
}

function onChipClick(g: { value: string }) {
  if (!chipWorks(g) || props.message.id == null) return;
  reactions.toggle(props.message.id, g.value, props.message.networkId);
}
</script>

<style scoped>
.reaction-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  /* Room below too: a highlighted line's background ends at the line's edge. */
  margin: var(--space-2) 0;
  white-space: normal;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  background: var(--bg-soft);
  border: 1px solid var(--border);
  border-radius: var(--radius-reaction);
  color: var(--fg-muted);
  font: inherit;
  /* An emoji's glyph sits low in the line; the extra pixel below centres it. */
  line-height: 1.2;
  padding: var(--space-2) var(--space-4) calc(var(--space-2) + 1px);
  cursor: pointer;
}
/* A value can be up to 64 graphemes; the tooltip shows the whole (#1014). Cut
   by the browser, so an emoji or a combining mark is never split. Clipped
   sideways only: `overflow: hidden` shaves the bottom off a low-sitting emoji. */
.value {
  max-width: 12ch;
  overflow-x: clip;
  overflow-y: visible;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chip:hover:not(:disabled) {
  background: color-mix(in srgb, var(--fg) 8%, var(--bg-soft));
  color: var(--fg);
}
/* Overrides the global button:disabled half opacity. */
.chip:disabled {
  opacity: 1;
  color: var(--fg-muted);
  cursor: default;
}
.chip.mine {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  border-color: color-mix(in srgb, var(--accent) 30%, transparent);
  color: var(--accent);
}
.chip.mine:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 25%, transparent);
}
/* Mixed toward --bg to stay dim in both themes. Even padding: the emoji's
   extra pixel below would push an icon above centre. */
.chip.add {
  color: color-mix(in srgb, var(--fg-muted) 35%, var(--bg));
  padding-bottom: var(--space-2);
}
.chip.add:hover:not(:disabled) {
  color: var(--fg);
}
</style>
