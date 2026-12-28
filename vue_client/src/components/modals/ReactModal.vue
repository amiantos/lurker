<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  The only place a touch screen can see who reacted. The field takes an emoji,
  a :shortcode:, or plain text, which the spec allows.
-->

<template>
  <AppModal word="react" :title="title" size="md" @close="reactions.closePicker()">
    <form class="modal-form" @submit.prevent="submitTyped">
      <div class="body">
        <p v-if="picker.text" class="quote">{{ picker.text }}</p>

        <ul v-if="groups.length" class="standing">
          <li v-for="g in groups" :key="g.value">
            <button
              type="button"
              class="standing-row"
              :class="{ mine: g.mine }"
              :disabled="!works(g.value)"
              :title="g.mine && !works(g.value) ? NO_TAKE_BACK : undefined"
              @click="choose(g.value)"
            >
              <span class="value" dir="auto">{{ g.value }}</span>
              <span class="who">{{ g.nicks.join(', ') }}</span>
            </button>
          </li>
        </ul>

        <template v-if="canReact">
          <!-- Search matches replace the quick picks in the same row, so the
               modal never resizes. -->
          <div ref="rowEl" class="quick">
            <button
              v-for="item in rowItems"
              :key="item.value"
              type="button"
              class="quick-btn"
              :class="{ mine: mineValues.has(item.value) }"
              :disabled="!works(item.value)"
              :title="
                !mineValues.has(item.value)
                  ? item.title
                  : works(item.value)
                    ? `Take back ${item.value}`
                    : NO_TAKE_BACK
              "
              @click="choose(item.value)"
            >
              {{ item.value }}
            </button>
          </div>

          <input
            ref="inputEl"
            :value="typed"
            @input="onTypedInput"
            @keydown.enter="blockImeEnter"
            class="typed"
            type="text"
            placeholder="search emoji, or react with any text"
            autocomplete="off"
            spellcheck="false"
          />
          <p v-if="tooLong" class="error inline">That's longer than a reaction can be.</p>
          <p v-else-if="typedValue && !works(typedValue)" class="meta">{{ NO_TAKE_BACK }}</p>
        </template>
        <p v-else class="meta">This network can't carry reactions right now.</p>
      </div>
      <footer class="modal-footer">
        <button type="button" class="btn-secondary" @click="reactions.closePicker()">Cancel</button>
        <button
          v-if="canReact"
          type="submit"
          class="btn-primary"
          :disabled="!typedValue || !works(typedValue)"
        >
          React
        </button>
      </footer>
    </form>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watchEffect } from 'vue';
import AppModal from '../AppModal.vue';
import { useReactionsStore } from '../../stores/reactions.js';
import { quickRow, useTopReactionsStore } from '../../stores/topReactions.js';
import { tagSupport, useNetworksStore } from '../../stores/networks.js';
import { blockImeEnter, useImeSafeInput } from '../../composables/useImeSafeInput.js';
import { reactionFromInput, searchEmojiByWordSync } from '../../utils/emojiShortcodes.js';
import { emojiFn, preloadEmoji } from '../../composables/useEmoji.js';
import { isValidReactionValue } from '../../../../shared/reactions.js';

const QUICK = ['👍', '❤️', '😂', '🎉', '😮', '😢', '👀', '🙏'];

const reactions = useReactionsStore();
// How many buttons the row has room for. A phone fits about the defaults; a
// desktop modal nearly twice that. Until it is measured (and where nothing
// lays out, as in tests), the defaults' number.
const rowEl = ref<HTMLElement | null>(null);
const rowSize = ref(QUICK.length);
function measureRow() {
  const el = rowEl.value;
  const button = el?.firstElementChild;
  if (!el || !button) return;
  const width = button.getBoundingClientRect().width;
  if (!width || !el.clientWidth) return;
  const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
  rowSize.value = Math.max(1, Math.floor((el.clientWidth + gap) / (width + gap)));
}
// A watcher, not onMounted: the row is absent where the network has no reactions.
watchEffect((onCleanup) => {
  const el = rowEl.value;
  if (!el || typeof ResizeObserver === 'undefined') return;
  measureRow();
  const observer = new ResizeObserver(measureRow);
  observer.observe(el);
  onCleanup(() => observer.disconnect());
});

// The emoji this account uses most lead the row and push the defaults along
// (#1659).
const quick = computed(() => quickRow(useTopReactionsStore().values, QUICK, rowSize.value));
const networks = useNetworksStore();
const picker = computed(() => reactions.picker);

const title = computed(() => (picker.value.nick ? `react to ${picker.value.nick}` : 'react'));
const groups = computed(() => reactions.groupsFor(picker.value.messageId));
const mineValues = computed(() => new Set(groups.value.filter((g) => g.mine).map((g) => g.value)));

const support = computed(() => {
  const id = picker.value.networkId;
  return tagSupport(id == null ? null : networks.states[id]);
});
const canReact = computed(() => support.value.react);

// Choosing a value the user already gave takes it back, which a network may deny even
// where it accepts new ones (+draft/unreact, #1101).
function works(value: string): boolean {
  return reactions.canToggle(picker.value.messageId ?? NaN, value, picker.value.networkId);
}
const NO_TAKE_BACK = "This network can't take a reaction back.";

const typed = ref('');
const onTypedInput = useImeSafeInput(typed);
const inputEl = ref<HTMLInputElement | null>(null);

const typedValue = computed(() => reactionFromInput(typed.value));
const tooLong = computed(() => !!typedValue.value && !isValidReactionValue(typedValue.value));

// Colons are optional: the field is only ever a reaction. Two characters before
// searching, as in the composer's picker (#402). Anything may be typed, to
// match a description (`crying face`, `flag: canada`, #1660). Reading
// emojiFn() recomputes this once the lazily-loaded table lands.
const suggestions = computed(() => {
  if (!emojiFn()) return [];
  const query = typed.value.trim().replace(/^:/, '').replace(/:$/, '').trim();
  return query.length >= 2 ? searchEmojiByWordSync(query, rowSize.value) : [];
});

const rowItems = computed(() =>
  suggestions.value.length
    ? suggestions.value.map((s) => ({ value: s.emoji, title: `:${s.name}:` }))
    : quick.value.map((q) => ({ value: q, title: `React ${q}` })),
);

function choose(value: string) {
  if (picker.value.messageId == null || !isValidReactionValue(value) || !works(value)) return;
  reactions.toggle(picker.value.messageId, value, picker.value.networkId);
  reactions.closePicker();
}

function submitTyped() {
  if (!typedValue.value || tooLong.value) return;
  choose(typedValue.value);
}

onMounted(() => {
  preloadEmoji();
  // Desktop only: focusing on a phone raises the keyboard over the quick row.
  if (window.matchMedia?.('(hover: hover)').matches) inputEl.value?.focus();
});
</script>

<style scoped>
.body {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  padding-bottom: var(--space-7);
}
.quote {
  margin: 0;
  color: var(--fg-muted);
  border-left: 2px solid var(--border);
  padding-left: var(--space-4);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.standing {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.standing-row {
  display: flex;
  gap: var(--space-4);
  width: 100%;
  text-align: left;
  background: none;
  border: 1px solid transparent;
  color: var(--fg);
  font: inherit;
  padding: var(--space-2) var(--space-3);
  cursor: pointer;
}
.standing-row:hover:not(:disabled) {
  border-color: var(--border);
}
/* The only place a long text reaction is shown whole (#1014). */
.standing-row .value {
  max-width: 50%;
  overflow-wrap: anywhere;
}
.standing-row.mine .value {
  color: var(--accent);
}
.standing-row .who {
  flex: 1;
  min-width: 0;
  color: var(--fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.quick {
  display: flex;
  /* The row holds as many picks as measureRow() finds room for; the clip is
     for the frame before it has measured. `clip` on one axis, unlike `hidden`,
     leaves the other visible: emoji give the buttons a fractional height, and
     `hidden` cut off their bottom border. */
  flex-wrap: nowrap;
  overflow-x: clip;
  overflow-y: visible;
  gap: var(--space-2);
}
.quick-btn {
  background: var(--bg-soft);
  border: 1px solid var(--border);
  border-radius: var(--radius-reaction);
  color: var(--fg);
  font: inherit;
  /* One width for every pick: measureRow() counts in whole buttons. */
  flex: none;
  width: 2.4em;
  padding: var(--space-2) 0;
  text-align: center;
  cursor: pointer;
}
.quick-btn:hover:not(:disabled) {
  border-color: var(--accent);
}
.quick-btn.mine {
  border-color: var(--accent);
}
.typed {
  background: var(--bg-soft);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: var(--space-3) var(--space-4);
  font: inherit;
}
.typed:focus {
  outline: 1px solid var(--accent);
}
.meta {
  margin: 0;
  color: var(--fg-muted);
}
</style>
