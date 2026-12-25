<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <AppModal word="search" title="search" size="lg" fill-height @close="$emit('close')">
    <div class="search-row">
      <input
        ref="inputEl"
        :value="queryInput"
        @input="onQueryInput"
        class="filter"
        type="text"
        placeholder="search messages — from:nick in:#channel on:network"
        autocomplete="off"
        spellcheck="false"
      />
    </div>
    <p v-if="store.error" class="error inline">{{ store.error }}</p>
    <ul v-if="visibleResults.length" ref="listEl" class="match-list" @scroll="onScroll">
      <HistoryMessageRow
        v-for="m in visibleResults"
        :key="`${m.networkId}::${m.target}::${m.id}`"
        :message="m"
        @jump="onJump"
      />
      <li v-if="store.loading" class="more">Loading…</li>
    </ul>
    <p v-else-if="store.loading" class="empty">Searching…</p>
    <p v-else-if="store.results.length" class="empty">All matches are from ignored users.</p>
    <p v-else-if="store.searched" class="empty">No matches.</p>
    <p v-else class="empty">Type to search your message history.</p>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch, nextTick } from 'vue';
import AppModal from '../AppModal.vue';
import HistoryMessageRow from '../messages/HistoryMessageRow.vue';
import { useSearchStore } from '../../stores/search.js';
import type { SearchResult } from '../../stores/search.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import type { HistoryMessage } from '../messages/HistoryMessageRow.vue';
import { useImeSafeInput } from '../../composables/useImeSafeInput.js';

const emit = defineEmits<{
  close: [];
  jump: [payload: { networkId: number; target: string; messageId: number }];
}>();

// `scope` set (opened from a buffer's topic bar): an ephemeral pre-filtered
// session. The global modal's store state is restored on close.
const props = defineProps<{ scope?: string | null }>();
const scoped = !!props.scope;

const store = useSearchStore();
const ignores = useIgnoresStore();
let scopedSnapshot: typeof store.$state | null = null;

// The server drops senders ignored at insert time; this also hides anyone
// ignored since, and restores rows on /unignore without a re-query. Matched on
// the whole message, so level-, channel- and pattern-scoped rules apply too.
const visibleResults = computed(() =>
  store.results.filter((m) => !ignores.isMessageHidden(m.networkId, m)),
);

const inputEl = ref<HTMLInputElement | null>(null);
const listEl = ref<HTMLUListElement | null>(null);

// Local mirror of the store's query: the dispatch is debounced, the field is not.
const queryInput = ref(scoped ? `${props.scope} ` : store.query);
const onQueryInput = useImeSafeInput(queryInput);
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
watch(queryInput, (val) => {
  store.setQuery(val);
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    store.runSearch();
  }, 200);
});

function onJump(m: HistoryMessage | SearchResult) {
  const id = typeof m.id === 'number' ? m.id : 0;
  emit('jump', { networkId: m.networkId, target: m.target, messageId: id });
  emit('close');
}

function onScroll() {
  const el = listEl.value;
  if (!el) return;
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
    store.loadMore();
  }
}

onMounted(() => {
  if (scoped) {
    scopedSnapshot = { ...store.$state };
    store.$patch({
      query: queryInput.value,
      results: [],
      nextBefore: null,
      loading: false,
      error: '',
      searched: false,
      lastUrl: null,
      scrollTop: 0,
    });
  }
  setTimeout(() => {
    inputEl.value?.focus();
    if (scoped) {
      // Cursor after the filter, not select-all: the first keystroke must not
      // wipe the scope.
      const len = inputEl.value?.value.length ?? 0;
      inputEl.value?.setSelectionRange(len, len);
    } else {
      inputEl.value?.select();
    }
  }, 0);
  nextTick(() => {
    const el = listEl.value;
    if (el && store.scrollTop > 0) el.scrollTop = store.scrollTop;
  });
});

onBeforeUnmount(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
  if (scoped && scopedSnapshot) {
    store.$patch(scopedSnapshot);
    return;
  }
  store.scrollTop = listEl.value?.scrollTop || 0;
});
</script>

<style scoped>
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
  /* Negative margin puts the scrollbar against the card border; the padding
     keeps rows aligned. */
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
