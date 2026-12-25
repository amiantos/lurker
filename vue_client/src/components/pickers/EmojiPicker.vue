<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Desktop `:shortcode:` emoji completion menu (#348). Opens at a 2+ character query (#402).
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
      <span class="emoji-line">
        <span class="emoji-glyph">{{ row.emoji }}</span>
        <span class="emoji-name">:{{ row.name }}:</span>
      </span>
    </template>
    <template #footer>
      <CommandUsageLine v-if="hint" :hint="hint" />
    </template>
  </VerticalPopover>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { searchEmojiSync } from '../../utils/emojiShortcodes.js';
import { emojiFn } from '../../composables/useEmoji.js';
import VerticalPopover from '../VerticalPopover.vue';
import CommandUsageLine from './CommandUsageLine.vue';
import type { PopoverNav } from '../popoverNav.js';
import type { UsageHint } from '../../lib/commands/completion.js';
import type { EmojiMatch } from '../../utils/emojiData.js';

const props = withDefaults(
  defineProps<{
    open?: boolean;
    // Shortcode body under the caret, without colons.
    query?: string;
    anchor?: HTMLElement | null;
    hint?: UsageHint | null;
  }>(),
  {
    open: false,
    query: '',
    anchor: null,
    hint: null,
  },
);

const emit = defineEmits<{
  select: [item: EmojiMatch];
  close: [];
}>();

const rows = computed<EmojiMatch[]>(() => {
  // emojiFn() is reactive and null until the lazily loaded table lands.
  if (!props.open || !emojiFn()) return [];
  return searchEmojiSync(props.query.trim(), 30);
});

function rowKey(row: EmojiMatch): string {
  return row.name;
}
function onSelect(row: EmojiMatch): void {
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
/* VerticalPopover's .row is space-between; a single wrapper keeps the pair left-aligned. */
.emoji-line {
  display: flex;
  align-items: center;
  gap: var(--space-5);
  min-width: 0;
}
.emoji-glyph {
  flex: none;
}
.emoji-name {
  color: var(--fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
