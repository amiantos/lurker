<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div v-if="open" class="mirc-picker" @pointerdown.stop @mousedown.prevent.stop>
    <!-- role=button + @mousedown.prevent keeps focus on the textarea so the
         iOS keyboard stays up. Actions fire on click, not pointerdown, so
         closing mid-touch can't redirect the second event to what's underneath. -->
    <!-- The picker stays open so fg and bg can both be staged before "apply"
         inserts one combined \x03fg,bg code. -->
    <div class="row styles">
      <div
        v-for="s in STYLES"
        :key="s.style"
        role="button"
        class="style"
        tabindex="0"
        :class="s.style"
        :title="s.title"
        :aria-label="s.title"
        @mousedown.prevent
        @click="emit('style', s.style)"
        @keydown.enter.prevent="emit('style', s.style)"
        @keydown.space.prevent="emit('style', s.style)"
      >
        {{ s.letter }}
      </div>
    </div>
    <div class="row slots">
      <div
        role="button"
        class="slot"
        tabindex="0"
        :class="{ active: slot === 'fg' }"
        :aria-pressed="slot === 'fg'"
        title="Pick the text colour"
        @mousedown.prevent
        @click="slot = 'fg'"
        @keydown.enter.prevent="slot = 'fg'"
        @keydown.space.prevent="slot = 'fg'"
      >
        <span class="chip" :style="chipStyle(staged.fg)"></span>
        fg
      </div>
      <div
        role="button"
        class="slot"
        tabindex="0"
        :class="{ active: slot === 'bg' }"
        :aria-pressed="slot === 'bg'"
        title="Pick the background colour"
        @mousedown.prevent
        @click="slot = 'bg'"
        @keydown.enter.prevent="slot = 'bg'"
        @keydown.space.prevent="slot = 'bg'"
      >
        <span class="chip" :style="chipStyle(staged.bg)"></span>
        bg
      </div>
    </div>
    <div class="swatch-grid">
      <div
        v-for="entry in swatches"
        :key="entry.code"
        role="button"
        class="swatch"
        tabindex="0"
        :class="{ picked: staged[slot] === entry.code }"
        :style="{ backgroundColor: entry.color }"
        :title="`mIRC ${entry.code}`"
        :aria-label="`mIRC colour ${entry.code}`"
        @mousedown.prevent
        @click="pick(entry.code)"
        @keydown.enter.prevent="pick(entry.code)"
        @keydown.space.prevent="pick(entry.code)"
      ></div>
    </div>
    <div class="row">
      <div
        role="button"
        class="action apply"
        tabindex="0"
        :class="{ disabled: !hasPick }"
        :aria-disabled="!hasPick"
        title="Insert the picked colour"
        @mousedown.prevent
        @click="apply"
        @keydown.enter.prevent="apply"
        @keydown.space.prevent="apply"
      >
        apply
      </div>
      <div
        role="button"
        class="action"
        tabindex="0"
        title="Clear formatting (inserts reset)"
        @mousedown.prevent
        @click="emit('reset')"
        @keydown.enter.prevent="emit('reset')"
        @keydown.space.prevent="emit('reset')"
      >
        clear
      </div>
      <div
        role="button"
        class="action"
        tabindex="0"
        title="Close"
        @mousedown.prevent
        @click="emit('close')"
        @keydown.enter.prevent="emit('close')"
        @keydown.space.prevent="emit('close')"
      >
        close
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch } from 'vue';
import { mircColor } from '../../utils/nickColor.js';
import { useMircPalette } from '../../composables/useNickColors.js';
import type { FormatStyle } from '../../composables/useComposerOverlay.js';

const STYLES: readonly { style: FormatStyle; letter: string; title: string }[] = [
  { style: 'bold', letter: 'B', title: 'Bold' },
  { style: 'italic', letter: 'I', title: 'Italic' },
  { style: 'underline', letter: 'U', title: 'Underline' },
  { style: 'strike', letter: 'S', title: 'Strikethrough' },
  { style: 'monospace', letter: 'M', title: 'Monospace' },
  { style: 'reverse', letter: 'R', title: 'Reverse (swap text and background colors)' },
];

type ColorTarget = 'fg' | 'bg';

// Swatch colours follow the user's palette; the wire format stays the
// standard mIRC code ("00".."15").
const mircPalette = useMircPalette();
const swatches = computed(() =>
  Array.from({ length: 16 }, (_, i) => ({
    code: i.toString().padStart(2, '0'),
    color: mircColor(i, mircPalette.value) ?? '#ffffff',
  })),
);

const props = withDefaults(
  defineProps<{
    open?: boolean;
  }>(),
  { open: false },
);

const emit = defineEmits<{
  // null for a slot that was left untouched.
  apply: [fg: string | null, bg: string | null];
  style: [style: FormatStyle];
  reset: [];
  close: [];
}>();

const slot = ref<ColorTarget>('fg');
const staged = reactive<{ fg: string | null; bg: string | null }>({ fg: null, bg: null });
const hasPick = computed(() => !!staged.fg || !!staged.bg);

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    staged.fg = null;
    staged.bg = null;
    slot.value = 'fg';
  },
);

function chipStyle(code: string | null): Record<string, string> {
  if (!code) return {};
  const c = swatches.value.find((p) => p.code === code)?.color;
  return c ? { backgroundColor: c } : {};
}

function pick(code: string): void {
  staged[slot.value] = code;
  if (slot.value === 'fg') slot.value = 'bg';
}

function apply(): void {
  if (!hasPick.value) return;
  emit('apply', staged.fg, staged.bg);
}
</script>

<style scoped>
.mirc-picker {
  position: absolute;
  right: var(--space-6);
  bottom: var(--space-3);
  background: var(--popup-bg);
  border: 1px solid var(--border);
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  z-index: var(--z-raised);
}
.swatch-grid {
  display: grid;
  grid-template-columns: repeat(8, 1.4em);
  grid-auto-rows: 1.4em;
  gap: var(--space-2);
}
.swatch {
  border: 1px solid var(--border);
  cursor: pointer;
  touch-action: manipulation;
}
.swatch:hover {
  outline: 1px solid var(--accent);
}
.swatch.picked {
  outline: 2px solid var(--accent);
}
.swatch:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.row {
  display: flex;
  justify-content: space-between;
  gap: var(--space-6);
}
.slots {
  gap: var(--space-2);
}
.slot {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: 1px 0;
  color: var(--fg-muted);
  border: 1px solid var(--border);
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
}
.slot:hover {
  color: var(--accent);
}
.slot.active {
  color: var(--fg);
  border-color: var(--accent);
}
.slot:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 1px;
}
.styles {
  gap: var(--space-2);
}
.style {
  flex: 1;
  text-align: center;
  padding: 1px 0;
  color: var(--fg-muted);
  border: 1px solid var(--border);
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
}
/* A touch browser keeps :hover on the last button tapped, which reads as
   "this style is on" in a row that stays open. */
@media (hover: hover) and (pointer: fine) {
  .style:hover {
    color: var(--accent);
  }
  .style.reverse:hover {
    color: var(--bg);
    background: var(--accent);
  }
}
.style:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 1px;
}
.style.bold {
  font-weight: bold;
}
.style.italic {
  font-style: italic;
}
.style.underline {
  text-decoration: underline;
}
.style.strike {
  text-decoration: line-through;
}
.style.monospace {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.style.reverse {
  color: var(--bg);
  background: var(--fg-muted);
}
.chip {
  width: 0.9em;
  height: 0.9em;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.action {
  color: var(--fg-muted);
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
}
.action:hover {
  color: var(--accent);
}
.action:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 2px;
}
.action.apply {
  color: var(--accent);
}
.action.apply.disabled {
  color: var(--fg-muted);
  cursor: default;
}
</style>
