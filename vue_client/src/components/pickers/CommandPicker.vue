<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Slash-command completion menu (#533). Rows come from lib/commands/completion.ts via
  MessageInput; nick and channel arguments open their own pickers instead.
-->

<template>
  <VerticalPopover
    ref="popover"
    :open="open"
    :rows="rows"
    :anchor="anchor"
    :ignore="[anchor]"
    reverse
    :row-key="rowKey"
    @select="onSelect"
    :pinned="hint !== null"
    @close="emit('close')"
  >
    <template #row="{ row }">
      <span class="value">{{ row.label ?? row.value }}</span>
      <span v-if="row.detail" class="detail">{{ row.detail }}</span>
    </template>
    <template #footer>
      <CommandUsageLine v-if="hint" :hint="hint" />
    </template>
  </VerticalPopover>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import VerticalPopover from '../VerticalPopover.vue';
import CommandUsageLine from './CommandUsageLine.vue';
import type { PopoverNav } from '../popoverNav.js';
import type { Candidate, UsageHint } from '../../lib/commands/completion.js';

withDefaults(
  defineProps<{
    open?: boolean;
    rows?: readonly Candidate[];
    anchor?: HTMLElement | null;
    hint?: UsageHint | null;
  }>(),
  {
    open: false,
    rows: () => [],
    anchor: null,
    hint: null,
  },
);

const emit = defineEmits<{
  select: [row: Candidate];
  close: [];
}>();

function rowKey(row: Candidate): string {
  return `${row.kind}:${row.value}`;
}
function onSelect(row: Candidate): void {
  emit('select', row);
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
.value {
  font-weight: 500;
  white-space: nowrap;
}
.detail {
  color: var(--fg-muted);
  margin-left: var(--space-6);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
}
</style>
