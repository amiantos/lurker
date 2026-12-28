<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  One row of emoji buttons that scrolls sideways: the reaction picker's quick
  row and the composer's emoji panel (#1751).
-->

<template>
  <div ref="rowEl" class="quick" @wheel="onWheel">
    <button
      v-for="item in items"
      :key="item.value"
      type="button"
      class="quick-btn"
      :class="{ mine: item.mine }"
      :disabled="item.disabled"
      :title="item.title"
      @click="emit('pick', item.value)"
    >
      {{ item.value }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';

export interface EmojiRowItem {
  value: string;
  title: string;
  /** Outlined: the user already gave this reaction. */
  mine?: boolean;
  disabled?: boolean;
}

const props = defineProps<{ items: readonly EmojiRowItem[] }>();
const emit = defineEmits<{ pick: [value: string] }>();

const rowEl = ref<HTMLElement | null>(null);

// A mouse wheel only turns vertically; let it move the row.
function onWheel(e: WheelEvent) {
  const el = rowEl.value;
  if (!el || el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
  el.scrollLeft += e.deltaY;
  e.preventDefault();
}

// Matches and picks share the row: a new list starts from its first button.
// By value, so a count changing under an open row doesn't move it.
watch(
  () => props.items.map((i) => i.value).join('\n'),
  () => {
    if (rowEl.value) rowEl.value.scrollLeft = 0;
  },
);
</script>

<style scoped>
.quick {
  display: flex;
  flex-wrap: nowrap;
  overflow-x: auto;
  scrollbar-width: none;
  gap: var(--space-2);
  /* A scroller clips its other axis too, and emoji give the buttons a
     fractional height: without this pixel their bottom border is cut off. */
  padding-block: 1px;
  margin-block: -1px;
}
.quick-btn {
  background: var(--bg-soft);
  border: 1px solid var(--border);
  border-radius: var(--radius-reaction);
  color: var(--fg);
  font: inherit;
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
</style>
