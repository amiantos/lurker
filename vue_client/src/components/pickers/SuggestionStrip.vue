<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!-- Suggestion strip overlaid on the StatusBar; shared by the nick and emoji suggesters. -->

<template>
  <div
    ref="rootEl"
    class="suggestion-strip"
    :class="{ visible: items.length > 0 }"
    @pointerdown.stop
    @mousedown.prevent.stop
  >
    <!-- iOS keyboard preservation: select on click, since closing the strip on
         pointerdown lets the mousedown land on the StatusBar and blur the textarea.
         A <div>, not a <button>: a focusable chip steals focus before mousedown.prevent. -->
    <div
      v-for="(item, i) in items"
      :key="keyFor(item)"
      role="button"
      class="chip"
      :class="{ active: i === activeIndex }"
      @mousedown.prevent
      @click="emit('select', item)"
      @mouseenter="emit('hover', i)"
    >
      <slot name="chip" :item="item" />
    </div>
  </div>
</template>

<script setup lang="ts" generic="T">
import { ref, watch, nextTick } from 'vue';

const props = defineProps<{
  items: readonly T[];
  keyFor: (item: T) => string;
  /** Owned by the host, which handles keyboard nav. */
  activeIndex: number;
}>();

const emit = defineEmits<{
  select: [item: T];
  hover: [index: number];
}>();

const rootEl = ref<HTMLElement | null>(null);

// The strip stays mounted while hidden, so scrollLeft persists. A new items
// reference means a reopen or a refresh, never mid-nav: snap back to the start.
watch(
  () => props.items,
  () => {
    nextTick(() => {
      if (rootEl.value) rootEl.value.scrollLeft = 0;
    });
  },
);

// Not scrollIntoView: it also resolves the vertical axis against the next
// scrollable ancestor and shifts the page by ~1px.
watch(
  () => props.activeIndex,
  () => {
    nextTick(() => {
      const strip = rootEl.value;
      const active = strip?.querySelector<HTMLElement>('.chip.active');
      if (!strip || !active) return;
      const stripRect = strip.getBoundingClientRect();
      const chipRect = active.getBoundingClientRect();
      if (chipRect.left < stripRect.left) {
        strip.scrollLeft -= stripRect.left - chipRect.left;
      } else if (chipRect.right > stripRect.right) {
        strip.scrollLeft += chipRect.right - stripRect.right;
      }
    });
  },
);
</script>

<style scoped>
/* Same chrome as StatusBar, so the bar disappears under the strip. */
.suggestion-strip {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  gap: 1ch;
  padding: 1ch var(--space-6) 0;
  background: var(--popup-bg);
  border-top: 1px solid var(--border);
  white-space: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
  z-index: var(--z-raised);
  opacity: 0;
  pointer-events: none;
  transition: opacity 80ms linear;
}
.suggestion-strip::-webkit-scrollbar {
  display: none;
}
.suggestion-strip.visible {
  opacity: 1;
  pointer-events: auto;
}
.chip {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.5ch;
  background: none;
  border: none;
  /* No vertical padding: a taller chip would lift the emoji glyph above the
     StatusBar's text baseline. */
  padding: 0 var(--space-3);
  font: inherit;
  color: var(--fg);
  cursor: pointer;
  user-select: none;
  /* Disables the iOS double-tap-zoom heuristic and its ~300ms click delay. */
  touch-action: manipulation;
}
/* No :hover rule: hover sets activeIndex, so `.active` covers mouse and
   keyboard without double-highlighting. */
.chip.active {
  background: var(--bg-soft);
}
</style>
