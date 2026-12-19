<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  `@`-mention completion menu. Thin wrapper over VerticalPopover (issue #212):
  it owns only the nick candidate list + row look; the shared popover owns
  positioning, dismissal, the iOS focus contract, and keyboard nav. `:ignore`
  is the anchor so a tap on the input bar (where the user is typing) keeps the
  menu open. `reverse` puts the best match at the bottom, nearest the input.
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
      <span v-if="row.hint" class="badge">{{ row.hint }}</span>
    </template>
    <template #footer>
      <CommandUsageLine v-if="hint" :hint="hint" />
    </template>
  </VerticalPopover>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { buildNickCandidates } from '../utils/nickCompletion.js';
import { folderFor } from '../utils/foldName.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useNickColors } from '../composables/useNickColors.js';
import { useDisplayNames } from '../composables/useDisplayNames.js';
import VerticalPopover from './VerticalPopover.vue';
import CommandUsageLine from './CommandUsageLine.vue';
import type { PopoverNav } from './popoverNav.js';
import type { UsageHint } from '../lib/commands/completion.js';
import type { Buffer } from '../stores/buffers.js';
import { GROUP_MENTION_HINTS, type GroupMention } from '../../../shared/mentions.js';

interface NickRow {
  nick: string;
  lc: string;
  recent: boolean;
  color: string | null;
  displayName?: string;
  // A group mention's row (`@everyone`): what it reaches.
  hint?: string;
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
    // The group mentions on offer here (`+draft/mentions`, shared/mentions.ts).
    // They never lead the list and never show on a bare `@`: a group is reached
    // by typing part of its name.
    groups?: readonly GroupMention[];
  }>(),
  {
    groups: () => [],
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
  // Bail before touching buffer/query/ignores while closed: a computed only
  // tracks the deps it reads, so this early return keeps the candidate list
  // from rebuilding (and re-coloring every nick) on each speakers/members
  // update behind a closed picker. The popover hides when closed anyway, so
  // returning [] here is behavior-neutral.
  if (!props.open) return [];
  const networkId = props.buffer?.networkId;
  const isIgnored = networkId
    ? (nick: string, userhost: string | null) => ignores.isIgnored(networkId, nick, userhost ?? '')
    : null;
  // Display names match too (#607): `@bra` finds the user shown as "Brad
  // Root"; the nick is what gets inserted.
  const nameOf = (nick: string) => displayNames.plainDisplayNameFor(networkId, nick);
  const nicks: NickRow[] = buildNickCandidates(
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
  const typed = props.query.toLowerCase();
  const groups: NickRow[] = typed
    ? props.groups
        .filter((g) => g.startsWith(typed))
        .map((g) => ({
          nick: `@${g}`,
          lc: `@${g}`,
          recent: false,
          color: null,
          hint: GROUP_MENTION_HINTS[g],
        }))
    : [];
  return [...nicks, ...groups];
});

function rowKey(row: NickRow): string {
  return row.lc;
}
function onSelect(row: NickRow): void {
  emit('select', row.nick);
}

// Forward keyboard nav to the popover so MessageInput's textarea keydown
// handler can drive it (the textarea keeps focus while the menu is open).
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
