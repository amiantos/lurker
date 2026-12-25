<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Input history menu opened from the `>` prompt, for mobile users without arrow keys (#204).
  Picking a row replaces the composer; it is not sent.
-->

<template>
  <VerticalPopover
    ref="popover"
    :open="open"
    :rows="rows"
    :anchor="anchor"
    :ignore="[toggleEl]"
    @select="onSelect"
    @close="emit('close')"
  >
    <template #row="{ row }">
      <span class="entry" :title="row.text">{{ row.text }}</span>
    </template>
  </VerticalPopover>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import VerticalPopover from '../VerticalPopover.vue';
import type { PopoverNav } from '../popoverNav.js';

const props = withDefaults(
  defineProps<{
    open?: boolean;
    // Oldest first, so the newest renders nearest the input.
    entries?: readonly string[];
    anchor?: HTMLElement | null;
    // The `>` toggle button. Its own click handler owns open/close, so a tap on it must not dismiss.
    toggleEl?: HTMLElement | null;
  }>(),
  {
    open: false,
    entries: () => [],
    anchor: null,
    toggleEl: null,
  },
);

// `index` is the entry's place in `entries`: two alike lines can have gone out
// differently (one of them a reply).
const emit = defineEmits<{
  select: [entry: string, index: number];
  close: [];
}>();

type Row = { text: string; index: number };
const rows = computed<readonly Row[]>(() => {
  if (!props.open) return [];
  const from = Math.max(0, props.entries.length - 50);
  return props.entries.slice(from).map((text, i) => ({ text, index: from + i }));
});

function onSelect(row: Row): void {
  emit('select', row.text, row.index);
}

// The textarea keeps focus while the menu is open, so MessageInput drives nav through these.
const popover = ref<PopoverNav | null>(null);
defineExpose({
  moveActive: (delta: number) => popover.value?.moveActive(delta),
  confirmActive: () => popover.value?.confirmActive(),
  hasCandidates: () => popover.value?.hasCandidates() ?? false,
});
</script>

<style scoped>
.entry {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
