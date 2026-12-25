<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Completes from joined channels only, not the /LIST directory (#154).
  `:ignore` is the anchor so a tap on the input bar keeps the menu open.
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
      <span class="channel">{{ row }}</span>
    </template>
    <template #footer>
      <CommandUsageLine v-if="hint" :hint="hint" />
    </template>
  </VerticalPopover>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { bufferKey, useBuffersStore } from '../../stores/buffers.js';
import { useRecentBuffersStore } from '../../stores/recentBuffers.js';
import { buildChannelCandidates } from '../../utils/channelCompletion.js';
import VerticalPopover from '../VerticalPopover.vue';
import CommandUsageLine from './CommandUsageLine.vue';
import type { PopoverNav } from '../popoverNav.js';
import type { UsageHint } from '../../lib/commands/completion.js';

const props = withDefaults(
  defineProps<{
    open?: boolean;
    // The token under the cursor, including its leading '#'.
    query?: string;
    networkId?: number | null;
    anchor?: HTMLElement | null;
    // Usage line of the slash command being typed (#1369).
    hint?: UsageHint | null;
  }>(),
  {
    open: false,
    query: '',
    networkId: null,
    anchor: null,
    hint: null,
  },
);

const emit = defineEmits<{
  select: [channel: string];
  close: [];
}>();

const buffers = useBuffersStore();
const recentBuffers = useRecentBuffersStore();

const rows = computed<string[]>(() => {
  // Return before reading the buffers store while closed, so buffer mutations
  // don't rebuild the list behind a closed picker.
  const networkId = props.networkId;
  if (!props.open || networkId == null) return [];
  // Recency rank comes from the store, not a prop: the order must match
  // MessageInput's Tab-completion.
  return buildChannelCandidates(buffers.forNetwork(networkId), props.query, (target) =>
    recentBuffers.rank(bufferKey(networkId, target)),
  ).slice(0, 50);
});

function rowKey(row: string): string {
  return row;
}
function onSelect(row: string): void {
  emit('select', row);
}

// The textarea keeps focus while the menu is open, so MessageInput drives nav.
const popover = ref<PopoverNav | null>(null);
defineExpose({
  moveActive: (delta: number) => popover.value?.moveActive(delta),
  confirmActive: () => popover.value?.confirmActive(),
  hasCandidates: () => popover.value?.hasCandidates() ?? false,
});
</script>

<style scoped>
.channel {
  font-weight: 500;
}
</style>
