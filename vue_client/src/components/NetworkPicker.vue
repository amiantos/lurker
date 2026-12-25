<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  First step of the add-network flow (#169): picking a network prefills
  NetworkForm. Content only; NetworkForm hosts it.
-->

<template>
  <div class="picker">
    <div class="search-row">
      <input
        :value="query"
        @input="onQueryInput"
        class="search"
        type="search"
        placeholder="Search networks…"
        autocomplete="off"
        spellcheck="false"
        aria-label="Search networks"
      />
      <!-- The tag chips come from the builtin catalogue; with the builtins
           hidden they would filter nothing. -->
      <button
        v-if="showTagFilter"
        type="button"
        class="filter-toggle"
        :class="{ on: showFilters || !!active }"
        :aria-expanded="showFilters"
        :aria-label="active ? `Filtering by ${active}` : 'Filter by tag'"
        :title="active ? `Filtering by ${active}` : 'Filter by tag'"
        @click="showFilters = !showFilters"
      >
        <FunnelIcon />
      </button>
    </div>

    <div v-if="showFilters && showTagFilter" class="tags" role="group" aria-label="Filter by tag">
      <button
        v-for="tag in builtinNetworkTags"
        :key="tag"
        type="button"
        class="tag-chip"
        :class="{ on: active === tag }"
        :aria-pressed="active === tag"
        @click="toggleTag(tag)"
      >
        {{ tag }}
      </button>
    </div>

    <ul class="list">
      <!-- Instance presets key on row id: instance_network does not enforce
           unique hosts. Builtin names are unique. -->
      <li v-for="net in filtered" :key="net.isInstance ? `i:${net.instanceId}` : net.name">
        <button type="button" class="net-card" @click="$emit('select', net)">
          <span class="net-head">
            <span class="net-name">{{ net.name }}</span>
            <span v-if="displayTags(net).length" class="net-tags">
              {{ displayTags(net).join(', ') }}
            </span>
            <span v-else-if="isRecommended(net)" class="net-instance">recommended</span>
          </span>
          <span class="net-statsrow">
            <span class="net-stats">
              <span
                v-if="net.users != null"
                class="stat"
                :title="countTitle(net, net.users, 'users')"
              >
                <UsersIcon /> {{ formatCount(net.users) }}
              </span>
              <span
                v-if="net.channels != null"
                class="stat"
                :title="countTitle(net, net.channels, 'channels')"
              >
                <HashIcon /> {{ formatCount(net.channels) }}
              </span>
            </span>
            <!-- An instance preset's badge moves here when its tags take the
                 place by the name. -->
            <span v-if="isRecommended(net) && displayTags(net).length" class="net-instance">
              recommended
            </span>
            <span v-else-if="!net.isInstance && hasLurker(net)" class="net-lurker">
              #lurker available
            </span>
          </span>
        </button>
      </li>
      <li v-if="!filtered.length" class="none">No networks match.</li>
    </ul>

    <!-- No manual entry when locked down: the server would refuse the host (403). -->
    <button
      v-if="presets.allowUserDefined && !allowedHosts"
      type="button"
      class="manual"
      @click="$emit('manual')"
    >
      Enter details manually →
    </button>
    <!-- On a hosted cell a host-limited account is a free one; /account is the
         control plane's page on this origin. -->
    <p v-else-if="allowedHosts" class="locked">
      This account can only connect to the networks listed above.
      <a v-if="config.isNode" href="/account">Subscribe to add any network.</a>
    </p>
    <p v-else class="locked">This server only allows the networks listed above.</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import {
  builtinNetworks,
  builtinNetworkTags,
  LURKER_TAG,
  type NetworkPreset,
} from '../utils/builtinNetworks.js';
import { useNetworkPresetsStore } from '../stores/networkPresets.js';
import { useAuthStore } from '../stores/auth.js';
import { useConfigStore } from '../stores/config.js';
import { foldHost } from '../../../shared/accountRestrictions.js';
import { useImeSafeInput } from '../composables/useImeSafeInput.js';
import { FunnelIcon, HashIcon, UsersIcon } from '@lucide/vue';

// `autoPickSole`: select a sole network when there is no manual entry. The emit
// carries `auto: true` so the parent can hide its way back here. Opt-in, because
// the add-network form's back link to this picker would loop.
const props = defineProps<{ autoPickSole?: boolean }>();
const emit = defineEmits<{ select: [net: NetworkPreset, auto?: boolean]; manual: [] }>();

const presets = useNetworkPresetsStore();
const auth = useAuthStore();
const config = useConfigStore();
// null means any host. The server enforces the list regardless.
const allowedHosts = computed<Set<string> | null>(() => {
  const hosts = auth.allowedNetworkHosts;
  return hosts ? new Set(hosts) : null;
});
// On failure the store stays permissive and empty: builtins only.
onMounted(() => {
  if (!presets.loaded) presets.fetchAll().catch(() => {});
});

// The lurker marker is shown as a badge, not in the card's tag list.
function displayTags(net: NetworkPreset): string[] {
  return net.tags.filter((t) => t !== LURKER_TAG);
}
function hasLurker(net: NetworkPreset): boolean {
  return net.tags.includes(LURKER_TAG);
}

// On a locked-down instance every network is the admin's, so no badge.
function isRecommended(net: NetworkPreset): boolean {
  return !!net.isInstance && presets.allowUserDefined;
}

function countTitle(net: NetworkPreset, n: number, what: string): string {
  const count = `${n.toLocaleString()} ${what}`;
  return net.isInstance ? count : `~${count} (netsplit.de average)`;
}

const showTagFilter = computed(
  () => presets.allowUserDefined && !allowedHosts.value && builtinNetworkTags.length > 0,
);

const query = ref('');
const onQueryInput = useImeSafeInput(query);
const active = ref<string | null>(null);
const showFilters = ref(false);

function toggleTag(tag: string): void {
  active.value = active.value === tag ? null : tag;
}

// 32976 -> "33k", 9208 -> "9.2k", 100 -> "100".
function formatCount(n: number): string {
  if (n >= 10000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

// Admin-defined presets first (#298). A locked-down instance offers no
// builtins: the server (services/networkPolicy) would refuse them.
const offered = computed<NetworkPreset[]>(() => {
  const all = presets.allowUserDefined
    ? [...presets.presets, ...builtinNetworks]
    : [...presets.presets];
  const hosts = allowedHosts.value;
  if (!hosts) return all;
  const listed = all.filter((n) => hosts.has(foldHost(n.host)));
  // An allowed host that is neither builtin nor preset gets a bare row with
  // manual entry's defaults, since manual entry is unavailable. Not under an
  // instance lockdown: the server refuses hosts off the instance's list.
  if (!presets.allowUserDefined) return listed;
  const known = new Set(listed.map((n) => foldHost(n.host)));
  for (const host of hosts) {
    if (known.has(host)) continue;
    listed.push({
      name: host,
      host,
      port: 6697,
      tls: true,
      website: '',
      users: null,
      channels: null,
      saslLikelyRequired: false,
      tags: [],
    });
  }
  return listed;
});

// Fires once, and only after the presets have loaded.
let autoPicked = false;
watch(
  [() => presets.loaded, offered],
  ([loaded, list]) => {
    if (!props.autoPickSole || autoPicked || !loaded) return;
    const manualEntry = presets.allowUserDefined && !allowedHosts.value;
    if (manualEntry || list.length !== 1) return;
    autoPicked = true;
    emit('select', list[0], true);
  },
  { immediate: true },
);

const filtered = computed<NetworkPreset[]>(() => {
  const q = query.value.trim().toLowerCase();
  const tag = active.value;
  return offered.value.filter((n) => {
    if (q && !n.name.toLowerCase().includes(q) && !n.tags.some((t) => t.toLowerCase().includes(q)))
      return false;
    // The tag filter never hides instance presets.
    if (tag && !n.isInstance && !n.tags.includes(tag)) return false;
    return true;
  });
});
</script>

<style scoped>
.picker {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  flex: 1;
  min-height: 0;
}
.search-row {
  display: flex;
  gap: var(--space-3);
  align-items: stretch;
}
.search {
  color: var(--fg);
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
}
.filter-toggle {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--fg-muted);
  padding: var(--space-1) var(--space-3);
  cursor: pointer;
}
.filter-toggle:hover {
  color: var(--fg);
  border-color: var(--fg-muted);
}
.filter-toggle.on {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--bg);
}
.tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-1);
}
.tag-chip {
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg-muted);
  padding: var(--space-1) var(--space-2);
  cursor: pointer;
  text-transform: lowercase;
}
.tag-chip:hover {
  color: var(--fg);
}
.tag-chip.on {
  background: var(--accent);
  color: var(--bg);
}
/* Negative margin puts the scrollbar against the card edge. */
.list {
  list-style: none;
  margin: 0 calc(-1 * var(--card-pad-x));
  padding: 0 var(--card-pad-x);
  overflow-y: auto;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.net-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: 100%;
  text-align: left;
  border: 0;
  border-radius: var(--radius);
  padding: var(--space-7);
  background: var(--bg-soft);
  cursor: pointer;
}
.net-card:hover {
  background: color-mix(in srgb, var(--accent) 14%, var(--bg-soft));
}
.net-head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  justify-content: space-between;
}
.net-name {
  color: var(--fg);
  font-weight: 600;
  flex-shrink: 0;
}
.net-tags {
  flex: 1;
  min-width: 0;
  color: var(--fg-muted);
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.net-statsrow {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-3);
}
.net-stats {
  display: flex;
  gap: var(--space-3);
  color: var(--fg-muted);
  white-space: nowrap;
}
.net-lurker {
  color: var(--warn);
  white-space: nowrap;
}
.net-instance {
  flex: 1;
  min-width: 0;
  color: var(--accent);
  text-align: right;
  white-space: nowrap;
}
.stat .lucide {
  opacity: 0.75;
}
.none {
  color: var(--fg-muted);
  padding: var(--space-4);
  text-align: center;
}
.locked {
  margin: 0;
  padding: var(--space-2) 0;
  color: var(--fg-muted);
}
.locked a {
  color: var(--accent);
}
.manual {
  align-self: flex-start;
  background: transparent;
  border: 0;
  padding: var(--space-2) 0;
  color: var(--accent);
  cursor: pointer;
  text-transform: lowercase;
}
.manual:hover {
  text-decoration: underline;
}

@media (max-width: 480px) {
  .net-tags,
  .net-lurker {
    display: none;
  }
}
</style>
