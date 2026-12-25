<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  The activity feed: highlights and other people's reactions to the user's
  lines, newest first, merged by the server (services/activityFeed.ts).
-->

<template>
  <AppModal word="activity" title="activity" size="lg" fill-height @close="$emit('close')">
    <template #actions>
      <button
        class="link sound-toggle"
        :title="soundEnabled ? 'mute highlight sound' : 'unmute highlight sound'"
        @click="toggleSound"
      >
        <Volume2Icon v-if="soundEnabled" />
        <VolumeXIcon v-else />
      </button>
    </template>

    <div class="search-row">
      <input
        :value="queryInput"
        @input="onQueryInput"
        class="filter"
        type="text"
        placeholder="filter activity — from:nick in:#channel on:network"
        autocomplete="off"
        spellcheck="false"
      />
    </div>
    <p v-if="store.error" class="error inline">{{ store.error }}</p>
    <ul v-if="visibleItems.length" ref="listEl" class="match-list" @scroll="onScroll">
      <HistoryMessageRow
        v-for="m in visibleItems"
        :key="m.kind === 'reaction' ? `r::${m.reactionId}` : `h::${m.id}`"
        :message="m"
        :reaction="m.kind === 'reaction' ? (m.value ?? null) : null"
        :unread="isUnread(m)"
        @jump="onJump"
      />
      <li v-if="store.loading" class="more">Loading…</li>
    </ul>
    <p v-else-if="store.loading" class="empty">Loading…</p>
    <p v-else-if="store.items.length" class="empty">All activity is from ignored users.</p>
    <p v-else-if="hasFilter" class="empty">No activity matches your filter.</p>
    <p v-else class="empty">No activity yet.</p>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppModal from '../AppModal.vue';
import HistoryMessageRow, { type HistoryMessage } from '../messages/HistoryMessageRow.vue';
import { useSettingsStore } from '../../stores/settings.js';
import { useHighlightsStore } from '../../stores/highlights.js';
import type { ActivityItem } from '../../stores/highlights.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useImeSafeInput } from '../../composables/useImeSafeInput.js';
import { Volume2Icon, VolumeXIcon } from '@lucide/vue';

const emit = defineEmits<{
  close: [];
  jump: [payload: { networkId: number; target: string; messageId: number }];
}>();

// `scope` (opened from a buffer's topic bar) filters the feed to that buffer.
// The global session is snapshotted and restored on close.
const props = defineProps<{ scope?: string | null }>();
const scoped = !!props.scope;

const settings = useSettingsStore();
const store = useHighlightsStore();
const ignores = useIgnoresStore();
let scopedSnapshot: typeof store.$state | null = null;

const listEl = ref<HTMLUListElement | null>(null);

// A reaction is judged as the reactor sending `value`, not as the line it
// sits on. Its host is stored with it, so a rule added later still applies.
const visibleItems = computed<ActivityItem[]>(() =>
  store.items.filter((m) =>
    m.kind === 'reaction'
      ? !ignores.isMessageHidden(m.networkId, { ...m, type: 'message', text: m.value ?? '' })
      : !ignores.isMessageHidden(m.networkId, m),
  ),
);

// A highlight past its buffer's read marker (#1529). Not a reaction, a line in
// a closed buffer, or one in a server buffer, where Lurker's own status lines
// can match a rule.
const buffers = useBuffersStore();
// By id: a renamed buffer's old name may belong to another buffer.
const buffersById = computed(() => {
  const byId = new Map<number, (typeof buffers.buffers)[string]>();
  for (const b of Object.values(buffers.buffers)) if (b.id != null) byId.set(b.id, b);
  return byId;
});
function isUnread(m: ActivityItem): boolean {
  if (m.kind !== 'highlight' || m.target.startsWith(':server:')) return false;
  const buf =
    m.bufferId != null
      ? buffersById.value.get(m.bufferId)
      : buffers.findByTarget(m.networkId, m.target);
  return !!buf && m.id > buf.lastReadId;
}

const hasFilter = computed(() => store.query.trim().length > 0);

// A page entirely from ignored users renders no list to scroll, so the next
// page is fetched automatically, up to this cap per filter.
const AUTO_FILL_MAX_PAGES = 5;
let autoFillFetched = 0;

// Mirrors the store's filter so the reload is debounced, not the text field.
const queryInput = ref(scoped ? `${props.scope} ` : store.query);
const onQueryInput = useImeSafeInput(queryInput);
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
watch(queryInput, (val) => {
  store.setQuery(val);
  autoFillFetched = 0;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    // skipIfSameFilter: the watcher also fires on no-op edits (a trailing space).
    store.loadInitial(true);
  }, 200);
});
onBeforeUnmount(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
  if (scoped && scopedSnapshot) store.$patch(scopedSnapshot);
});

function onScroll(): void {
  const el = listEl.value;
  if (!el) return;
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
    store.loadMore();
  }
}

watch(
  () => [visibleItems.value.length, store.loading, store.hasMore] as const,
  ([visible, loading, hasMore]) => {
    if (visible === 0 && hasMore && !loading && autoFillFetched < AUTO_FILL_MAX_PAGES) {
      autoFillFetched += 1;
      store.loadMore();
    }
  },
);

const soundEnabled = computed(() => !!settings.effective('notifications.highlight.sound.enabled'));

async function toggleSound(): Promise<void> {
  try {
    await settings.setValue('notifications.highlight.sound.enabled', !soundEnabled.value);
  } catch (_) {
    /* best-effort */
  }
}

onMounted(() => {
  if (scoped) {
    // The scoped filter must be set before the initial load.
    scopedSnapshot = { ...store.$state };
    store.setQuery(queryInput.value);
  }
  store.loadInitial();
});

function onJump(m: HistoryMessage): void {
  emit('jump', { networkId: m.networkId, target: m.target, messageId: Number(m.id) });
  emit('close');
}
</script>

<style scoped>
.link {
  background: none;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  padding: 0 var(--space-2);
}
.link:hover {
  color: var(--accent);
}
.link:disabled {
  opacity: 0.5;
  cursor: default;
}
.sound-toggle {
  font-size: var(--icon-md);
}

.search-row {
  margin-bottom: var(--space-6);
}
.filter {
  width: 100%;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: var(--space-4) var(--space-5);
  font: inherit;
}
.filter:focus {
  outline: none;
  border-color: var(--accent);
}

.match-list {
  list-style: none;
  /* Negative margin puts the scrollbar against the card border. */
  margin: 0 calc(-1 * var(--card-pad-x));
  padding: 0 var(--card-pad-x);
  overflow-y: auto;
  flex: 1;
  min-height: 0;
}
.more {
  text-align: center;
  color: var(--fg-muted);
  font-style: italic;
  padding: var(--space-4);
}
.empty {
  text-align: center;
  color: var(--fg-muted);
  font-style: italic;
  padding: var(--space-10);
}
.error.inline {
  color: var(--bad);
  padding: var(--space-4) 0;
  margin: 0;
}
</style>
