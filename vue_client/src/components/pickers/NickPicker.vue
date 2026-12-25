<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  `@`-mention completion menu. `:ignore` is the anchor so a tap on the input
  bar keeps the menu open; `reverse` puts the best match nearest the input.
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
      <span class="nick" :style="row.color ? { color: row.color } : null">{{
        row.displayName ?? row.nick
      }}</span>
      <span v-if="row.displayName" class="badge">{{ row.nick }}</span>
      <span v-if="row.recent" class="badge">recent</span>
    </template>
    <template #footer>
      <CommandUsageLine v-if="hint" :hint="hint" />
    </template>
  </VerticalPopover>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { buildNickCandidates } from '../../utils/nickCompletion.js';
import { folderFor } from '../../utils/foldName.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useNickColors } from '../../composables/useNickColors.js';
import { useDisplayNames } from '../../composables/useDisplayNames.js';
import VerticalPopover from '../VerticalPopover.vue';
import CommandUsageLine from './CommandUsageLine.vue';
import type { PopoverNav } from '../popoverNav.js';
import type { UsageHint } from '../../lib/commands/completion.js';
import type { Buffer } from '../../stores/buffers.js';

interface NickRow {
  nick: string;
  lc: string;
  recent: boolean;
  color: string | null;
  displayName?: string;
}

const props = withDefaults(
  defineProps<{
    open?: boolean;
    query?: string;
    buffer?: Buffer | null;
    selfNick?: string;
    anchor?: HTMLElement | null;
    // The usage line of the slash command being typed, pinned under the rows (#1369).
    hint?: UsageHint | null;
  }>(),
  {
    open: false,
    query: '',
    buffer: null,
    selfNick: '',
    anchor: null,
    hint: null,
  },
);

const emit = defineEmits<{
  select: [nick: string];
  close: [];
}>();

const ignores = useIgnoresStore();
const nickColors = useNickColors();
const displayNames = useDisplayNames();

const rows = computed<NickRow[]>(() => {
  // Returning before reading any other dep keeps the list from rebuilding on
  // every speakers/members update while closed.
  if (!props.open) return [];
  const networkId = props.buffer?.networkId;
  const isIgnored = networkId
    ? (nick: string, userhost: string | null) => ignores.isIgnored(networkId, nick, userhost ?? '')
    : null;
  // Display names match too; the nick is what gets inserted (#607).
  const nameOf = (nick: string) => displayNames.plainDisplayNameFor(networkId, nick);
  return buildNickCandidates(
    props.buffer,
    props.selfNick,
    props.query,
    isIgnored,
    nameOf,
    folderFor(networkId),
  )
    .slice(0, 50)
    .map((c) => ({
      nick: c.nick,
      lc: c.nick.toLowerCase(),
      recent: c.recent,
      color: nickColors.color(c.nick, networkId),
      ...(c.displayName ? { displayName: c.displayName } : {}),
    }));
});

function rowKey(row: NickRow): string {
  return row.lc;
}
function onSelect(row: NickRow): void {
  emit('select', row.nick);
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
.nick {
  font-weight: 500;
}
.badge {
  color: var(--fg-muted);
  font-style: italic;
}
</style>
