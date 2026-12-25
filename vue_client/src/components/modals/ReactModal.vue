<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  The react picker. Shows what's already on the line and who put it there (the
  only place a touch screen can see that), a row of quick reactions, and a
  field for anything else: an emoji, a :shortcode:, or plain text like "lol",
  which the spec allows and IRC people actually use. Every choice toggles —
  picking a reaction you already gave takes it back.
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
          <!-- The quick picks, or — once the field has a search — its matches in
               their place: one row either way, so the modal never resizes. -->
          <div class="quick">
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
import { computed, onMounted, ref } from 'vue';
import AppModal from '../AppModal.vue';
import { useReactionsStore } from '../../stores/reactions.js';
import { tagSupport, useNetworksStore } from '../../stores/networks.js';
import { blockImeEnter, useImeSafeInput } from '../../composables/useImeSafeInput.js';
import { reactionFromInput, searchEmojiSync } from '../../utils/emojiShortcodes.js';
import { emojiFn, preloadEmoji } from '../../composables/useEmoji.js';
import { isValidReactionValue } from '../../../../shared/reactions.js';

// The usual suspects. Anything else is a keystroke away in the field.
const QUICK = ['👍', '❤️', '😂', '🎉', '😮', '😢', '👀', '🙏'];

const reactions = useReactionsStore();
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

// Choosing a value of ours takes it back, which the network may not allow even
// where it takes a new one (+draft/unreact denied, #1101): the store decides.
function works(value: string): boolean {
  return reactions.canToggle(picker.value.messageId ?? NaN, value, picker.value.networkId);
}
const NO_TAKE_BACK = "This network can't take a reaction back.";

const typed = ref('');
const onTypedInput = useImeSafeInput(typed);
const inputEl = ref<HTMLInputElement | null>(null);

const typedValue = computed(() => reactionFromInput(typed.value));
const tooLong = computed(() => !!typedValue.value && !isValidReactionValue(typedValue.value));

// Emoji suggestions for whatever's typed — `skul` finds 💀 as `:skul` does; the
// colons are optional here, since the field is only ever a reaction. A
// suggestion is one tap away while Enter still sends the text as typed, so a
// text reaction like `lol` loses nothing. Two characters before searching, as
// the composer's picker waits (#402). emojiFn() makes this recompute once the
// lazily-loaded table lands.
const suggestions = computed(() => {
  if (!emojiFn()) return [];
  const m = typed.value.trim().match(/^:?([\w+-]{2,}):?$/);
  if (!m) return [];
  // Aliases share a glyph (`:+1:` / `:thumbsup:`): one button per emoji, and
  // search a little past the cap so dropping them doesn't leave the row short.
  const seen = new Set<string>();
  return searchEmojiSync(m[1], QUICK.length * 3)
    .filter((s) => !seen.has(s.emoji) && !!seen.add(s.emoji))
    .slice(0, QUICK.length);
});

// What the one row shows: matches while there are any, the quick picks
// otherwise. Capped at QUICK's length so a search never outgrows the row the
// quick picks already fit on.
const rowItems = computed(() =>
  suggestions.value.length
    ? suggestions.value.map((s) => ({ value: s.emoji, title: `:${s.name}:` }))
    : QUICK.map((q) => ({ value: q, title: `React ${q}` })),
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
  // Desktop only: a focused field on a phone throws the keyboard over the quick
  // row, which is what most people came for.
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
/* The one place a long text reaction is shown whole (#1014): it wraps, and
   leaves the names beside it at least half the row. */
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
  /* One line, always: a narrow phone clips the last pick rather than wrapping
     and resizing the modal under the user's thumb. Clipped sideways ONLY —
     `overflow: hidden` clips every edge, and with emoji making the buttons a
     fractional height it shaved off their bottom border. `clip` on one axis,
     unlike `hidden`, leaves the other visible. */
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
  min-width: 2.4em;
  padding: var(--space-2) var(--space-3);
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
