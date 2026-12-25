<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="members">
    <p v-if="loading" class="loading">Loading members…</p>
    <ul v-else ref="listEl">
      <li
        v-for="m in sorted"
        :key="nickOf(m)"
        :class="liClass(m)"
        @click="onRowClick($event, m)"
        @contextmenu.prevent="onRowContextMenu($event, m)"
      >
        <span class="prefix" :style="prefixStyle(m)">{{ prefixOf(m) }}</span>
        <span class="nick" :style="nickStyle(m)" :title="nickOf(m)">{{ labelOf(m) }}</span>
        <button
          type="button"
          class="row-actions"
          title="Actions"
          aria-label="Member actions"
          @click.stop="onActionsClick($event, m)"
          @contextmenu.stop.prevent
        >
          <EllipsisVerticalIcon />
        </button>
      </li>
    </ul>
    <IgnoreModal
      v-if="modalMember"
      :nick="nickOf(modalMember)"
      :user="userOf(modalMember)"
      :host="hostOf(modalMember)"
      :network-id="buffer?.networkId ?? null"
      @close="modalMember = null"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useNetworksStore } from '../../stores/networks.js';
import { sameName } from '../../utils/foldName.js';
import { useBuffersStore, type BufferMember, bufferNeedsHydration } from '../../stores/buffers.js';
import { useNickColors } from '../../composables/useNickColors.js';
import { useDisplayNames } from '../../composables/useDisplayNames.js';
import { useMemberActions } from '../../composables/useMemberActions.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useSettingsStore } from '../../stores/settings.js';
import {
  prefixOf as modePrefixOf,
  prefixClass as modePrefixClass,
  prefixRank,
} from '../../utils/memberPrefix.js';
import IgnoreModal from '../modals/IgnoreModal.vue';
import { EllipsisVerticalIcon } from '@lucide/vue';

const networks = useNetworksStore();
const settings = useSettingsStore();
const buffers = useBuffersStore();
const nicks = useNickColors();
const displayNames = useDisplayNames();
const memberActions = useMemberActions();
const ignores = useIgnoresStore();
const modalMember = ref<BufferMember | null>(null);
const listEl = ref<HTMLElement | null>(null);

const buffer = computed(() => (networks.activeKey ? buffers.byKey(networks.activeKey) : null));
const members = computed((): BufferMember[] => buffer.value?.members || []);
// "Loading members…" only while there is a list to wait for (lurker#1292): the
// buffer knows nothing yet, we are in the channel, and its network is up. A
// parted channel, a channel on a down network, or a provisional list shows
// what it has — the list, or nothing — as before.
const loading = computed(() => {
  const b = buffer.value;
  if (!b || b.networkId == null || b.membersKnown !== 'none' || !b.joined) return false;
  return networks.states[b.networkId]?.state === 'connected';
});
// The list normally rides the buffer's hydration. A buffer that is hydrated,
// idle, and still not knowing its list is some path that did not — ask
// outright (once per socket). Idle matters: `bufferNeedsHydration` is false
// while a fetch is in flight too, and asking then would hand the socket the
// list twice, once here and once with the reply (~300 KB each on a big room).
watch(
  () => [
    buffer.value?.networkId,
    buffer.value?.target,
    buffer.value?.membersKnown,
    buffer.value?.joined,
    buffer.value?.loadingHistory,
    buffer.value?.detached,
  ],
  () => {
    const b = buffer.value;
    if (!b || b.networkId == null || b.membersKnown === 'full') return;
    if (b.loadingHistory || b.detached || bufferNeedsHydration(b)) return;
    buffers.ensureMembers(b.networkId, b.target);
  },
  { immediate: true },
);
const selfNick = computed(() => {
  const b = buffer.value;
  if (!b || b.networkId == null) return null;
  return networks.states[b.networkId]?.nick || null;
});
const memberPrefix = computed(() => networks.prefixFor(buffer.value?.networkId));
// The current user's own modes in this channel, used to gate the operator
// actions in the member context menu.
const selfModes = computed<string[]>(() => {
  const sn = selfNick.value;
  if (!sn) return [];
  const me = members.value.find((m) => sameName(buffer.value?.networkId, nickOf(m), sn));
  return me && Array.isArray(me.modes) ? me.modes : [];
});

watch(
  () => networks.activeKey,
  () => {
    if (listEl.value) listEl.value.scrollTop = 0;
  },
  { flush: 'post' },
);

function isSelf(m: BufferMember): boolean {
  return sameName(buffer.value?.networkId, nickOf(m), selfNick.value);
}
function nickStyle(m: BufferMember): { color: string } | null {
  // Away members render in a flat muted color — the .away CSS rule wins
  // regardless of inline style, but skipping the inline color keeps the DOM
  // honest.
  if (isAway(m)) return null;
  if (isSelf(m)) return { color: nicks.selfColorOn(buffer.value?.networkId) };
  const c = nicks.color(nickOf(m), buffer.value?.networkId);
  return c ? { color: c } : null;
}
// The prefix in the nick's colour, over its rank colour (#1403).
function prefixStyle(m: BufferMember): { color: string } | null {
  return settings.effective('look.nick.mode_prefix_nick_color') ? nickStyle(m) : null;
}

function nickOf(m: BufferMember): string {
  return m.nick;
}
// What the row prints (#607): the display name, plain, else the nick. The
// row's key, sort, colour and title all stay on the nick.
function labelOf(m: BufferMember): string {
  return displayNames.labelFor(buffer.value?.networkId, nickOf(m));
}
function userOf(m: BufferMember): string | null {
  return m.user ?? null;
}
function hostOf(m: BufferMember): string | null {
  return m.host ?? null;
}
function modesOf(m: BufferMember): string[] {
  return Array.isArray(m?.modes) ? m.modes : [];
}

// Click handlers funnel through one builder so right-click, row-click
// (mobile tap, desktop click — member rows have no other action), and the
// hover three-dots all open the same menu. Anchor by event coords for the
// row paths and by button rect for the three-dots so the popup drops out
// from the affordance the user actually pointed at.
function menuContext() {
  return {
    networkId: buffer.value?.networkId ?? 0,
    isSelf,
    onIgnore: (m: BufferMember) => {
      modalMember.value = m;
    },
    channel: buffer.value?.target ?? null,
    selfModes: selfModes.value,
  };
}
function onRowClick(e: MouseEvent, m: BufferMember): void {
  if (!buffer.value) return;
  // Left-click: pass the row as the trigger so re-clicking it toggles closed.
  memberActions.openMenuFor(m, menuContext(), e.clientX, e.clientY, e.currentTarget as Element);
}
function onRowContextMenu(e: MouseEvent, m: BufferMember): void {
  if (!buffer.value) return;
  // Right-click: no trigger — a second right-click repositions, as is conventional.
  memberActions.openMenuFor(m, menuContext(), e.clientX, e.clientY);
}
function onActionsClick(e: MouseEvent, m: BufferMember): void {
  if (!buffer.value) return;
  memberActions.openMenuFromButton(m, menuContext(), e.currentTarget as Element);
}
function prefixOf(m: BufferMember): string {
  return modePrefixOf(modesOf(m), memberPrefix.value);
}
function prefixClass(m: BufferMember): string {
  return modePrefixClass(modesOf(m), memberPrefix.value);
}
function isAway(m: BufferMember): boolean {
  return !!m?.away;
}
function liClass(m: BufferMember): string[] {
  const classes: string[] = [];
  const p = prefixClass(m);
  if (p) classes.push(p);
  if (isAway(m)) classes.push('away');
  return classes;
}

const sorted = computed(() => {
  const networkId = buffer.value?.networkId;
  const channel = buffer.value?.target ?? '';
  const list = members.value;
  // Self is always visible — guards against the corner case of a mask
  // matching the user's own nick (or a hostmask the server-side nick
  // happens to fall into) which would otherwise vanish them from their
  // own nicklist. Only whole-identity ALL rules drop a member here — a
  // content/level/NOHIGHLIGHT rule leaves them in the nicklist (#301).
  const filtered = networkId
    ? list.filter((m) => {
        if (isSelf(m)) return true;
        const nick = nickOf(m);
        const userhost = m.user && m.host ? `${nick}!${m.user}@${m.host}` : null;
        return !ignores.isMemberHidden(networkId, nick, userhost, channel);
      })
    : list;
  // Rank each member once, not once per comparison.
  const prefix = memberPrefix.value;
  return filtered
    .map((m) => ({ m, rank: prefixRank(modesOf(m), prefix) }))
    .toSorted((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return nickOf(a.m).localeCompare(nickOf(b.m), undefined, { sensitivity: 'base' });
    })
    .map(({ m }) => m);
});
</script>

<style scoped>
.members {
  background: var(--member-bg);
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
ul {
  list-style: none;
  margin: 0;
  padding: var(--space-2) 0;
  overflow: auto;
  flex: 1;
  min-height: 0;
}
.loading {
  margin: 0;
  padding: var(--space-2) var(--space-5);
  color: var(--fg-muted);
  font-style: italic;
}
li {
  display: flex;
  align-items: baseline;
  gap: var(--space-1);
  padding: 1px var(--space-5);
  min-width: 0;
  user-select: none;
  cursor: pointer;
  position: relative;
}
li:hover {
  background: var(--bg-soft);
}

/* Hover affordance — floats over the right edge of the row instead of taking
   a flex slot, so long nicks aren't pushed into a narrower column when the
   button is hidden. A short gradient fade behind the icon (matched to the
   row's hover background) keeps the glyph readable on top of any nick that
   gets truncated under it. Hidden entirely on touch breakpoints; mobile uses
   tap-anywhere-on-row to open the same menu. */
.row-actions {
  position: absolute;
  right: 0;
  top: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  padding: 0 var(--space-4) 0 var(--space-7);
  background: linear-gradient(to right, transparent 0, var(--bg-soft) 12px);
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  line-height: 1;
  opacity: 0;
  /* No fade: starting one costs Safari a pass over the whole list, on every
     row the pointer crosses (#1619, measured in the buffer list). */
}
li:hover .row-actions,
.row-actions:focus-visible {
  opacity: 1;
}
.row-actions:hover {
  color: var(--fg);
}
@media (max-width: 768px) {
  .row-actions {
    display: none;
  }
}
.prefix {
  width: 10px;
  flex: 0 0 auto;
  text-align: center;
  color: var(--fg-muted);
}
li.mode-owner .prefix {
  color: var(--member-owner);
}
li.mode-admin .prefix {
  color: var(--member-admin);
}
li.mode-op .prefix {
  color: var(--member-op);
}
li.mode-halfop .prefix {
  color: var(--member-halfop);
}
li.mode-voice .prefix {
  color: var(--member-voice);
}
.nick {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--accent);
}
/* Away nicks lose all per-user color and render in a flat muted gray. The
   rule overrides the inline nickStyle (which is suppressed for away anyway)
   and the prefix mode colors so the whole row reads as inert. */
li.away .nick,
li.away .prefix {
  color: var(--member-away) !important;
}
</style>
