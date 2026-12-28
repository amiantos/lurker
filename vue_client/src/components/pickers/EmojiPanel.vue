<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  The composer's emoji picker (#1751): the reaction picker's row and search,
  putting each pick into the draft. It stays open, since one emoji is often
  followed by another.
-->

<template>
  <div class="emoji-panel" @pointerdown.stop>
    <!-- @mousedown.prevent: a click on a pick leaves the focus where it was, in
         the draft or in the search field. -->
    <EmojiRow :items="rowItems" @pick="insertEmoji" @mousedown.prevent />
    <div class="field">
      <input
        ref="inputEl"
        :value="typed"
        @input="onTypedInput"
        @keydown="onKeydown"
        class="typed"
        type="text"
        placeholder="search emoji"
        aria-label="Search emoji"
        autocomplete="off"
        spellcheck="false"
      />
      <!-- A touch screen has no Escape, and the panel covers its own toggle. -->
      <button
        type="button"
        class="close"
        title="Close"
        aria-label="Close"
        @mousedown.prevent
        @click="emit('close')"
      >
        <XIcon />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { XIcon } from '@lucide/vue';
import EmojiRow from './EmojiRow.vue';
import { insertEmoji } from '../../composables/useComposerOverlay.js';
import { isImeKey, useImeSafeInput } from '../../composables/useImeSafeInput.js';
import { preloadEmoji } from '../../composables/useEmoji.js';
import { useEmojiPicks } from '../../composables/useEmojiPicks.js';

const props = withDefaults(defineProps<{ query?: string }>(), { query: '' });
const emit = defineEmits<{ close: [] }>();

const typed = ref(props.query);
const onTypedInput = useImeSafeInput(typed);
const inputEl = ref<HTMLInputElement | null>(null);

const { quick, matches } = useEmojiPicks(typed);
const rowItems = computed(() =>
  matches.value.length
    ? matches.value.map((m) => ({ value: m.emoji, title: `:${m.name}:` }))
    : quick.value.map((q) => ({ value: q, title: q })),
);

// Enter takes the best match and clears the field for the next search; Escape
// closes. Neither while an IME is composing: both keys are its own then.
function onKeydown(e: KeyboardEvent) {
  if (isImeKey(e)) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    // Not also the draft's Escape, nor the app's.
    e.stopPropagation();
    emit('close');
    return;
  }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const best = matches.value[0];
  if (!best) return;
  insertEmoji(best.emoji);
  typed.value = '';
}

onMounted(() => {
  preloadEmoji();
  // Desktop only: focusing on a phone swaps the draft's keyboard for this field's.
  // A search asked for by /emoji is one the user means to keep typing.
  if (props.query || window.matchMedia?.('(hover: hover)').matches) inputEl.value?.focus();
});
</script>

<style scoped>
/* The same corner and frame as the colour picker, which it never shares the
   screen with. */
.emoji-panel {
  position: absolute;
  right: var(--space-6);
  bottom: var(--space-3);
  width: min(28em, calc(100% - 2 * var(--space-6)));
  box-sizing: border-box;
  background: var(--popup-bg);
  border: 1px solid var(--border);
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  z-index: var(--z-raised);
}
/* iOS brings a focused input into view by scrolling its nearest scrollable
   ancestor, or the visual viewport when there is none, which leaves a gap
   above the keyboard. This is that ancestor, as .composer-host is for the
   draft; nothing actually scrolls. */
.field {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  overflow-y: scroll;
  scrollbar-width: none;
}
.field::-webkit-scrollbar {
  display: none;
}
.typed {
  flex: 1;
  background: var(--bg-soft);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: var(--space-3) var(--space-4);
  font: inherit;
  min-width: 0;
}
/* Inside the border: .field clips anything drawn outside it. */
.typed:focus {
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}
.close {
  display: flex;
  background: none;
  border: none;
  padding: var(--space-2);
  color: var(--fg-muted);
  font: inherit;
  cursor: pointer;
  touch-action: manipulation;
}
.close:hover {
  color: var(--accent);
}
.close:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}
</style>
