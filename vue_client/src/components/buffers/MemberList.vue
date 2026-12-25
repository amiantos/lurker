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
// Only while a list is on its way: joined, network up, nothing known yet (#1292).
const loading = computed(() => {
  const b = buffer.value;
  if (!b || b.networkId == null || b.membersKnown !== 'none' || !b.joined) return false;
  return networks.states[b.networkId]?.state === 'connected';
});
// The list normally arrives with hydration; ask only for a hydrated, idle
// buffer that still lacks it. `bufferNeedsHydration` is also false mid-fetch,
// and asking then would deliver the list twice.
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
  if (isAway(m)) return null;
  if (isSelf(m)) return { color: nicks.selfColorOn(buffer.value?.networkId) };
  const c = nicks.color(nickOf(m), buffer.value?.networkId);
  return c ? { color: c } : null;
}
function prefixStyle(m: BufferMember): { color: string } | null {
  return settings.effective('look.nick.mode_prefix_nick_color') ? nickStyle(m) : null;
}

function nickOf(m: BufferMember): string {
  return m.nick;
}
// Display name, else the nick (#607). Key, sort, colour and title stay on the nick.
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
  // The row is the trigger, so a second click toggles the menu closed.
  memberActions.openMenuFor(m, menuContext(), e.clientX, e.clientY, e.currentTarget as Element);
}
function onRowContextMenu(e: MouseEvent, m: BufferMember): void {
  if (!buffer.value) return;
  // No trigger: a second right-click repositions the menu.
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
  // Self always shows, even when an ignore mask matches it. Only
  // whole-identity ALL rules hide a member (#301).
  const filtered = networkId
    ? list.filter((m) => {
        if (isSelf(m)) return true;
        const nick = nickOf(m);
        const userhost = m.user && m.host ? `${nick}!${m.user}@${m.host}` : null;
        return !ignores.isMemberHidden(networkId, nick, userhost, channel);
      })
    : list;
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

/* Overlays the row's right edge instead of taking a flex slot, so it never
   narrows the nick column. */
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
  /* No transition: starting one costs Safari a pass over the whole list on
     every row the pointer crosses (#1619). */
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
li.away .nick,
li.away .prefix {
  color: var(--member-away) !important;
}
</style>
