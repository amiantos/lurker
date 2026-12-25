<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  The shares browser (#547, #1085); with `view="dcc"` it is the DCC window (DccFilesTab).
  Shares search is server-side: the client holds only the pages it has scrolled through.
-->

<template>
  <AppModal :word="view" :title="title" size="xl" fill-height @close="onClose">
    <div class="filters">
      <div class="search-row">
        <div class="search">
          <SearchIcon class="search-icon" />
          <input
            ref="searchEl"
            :value="onDcc ? dccQuery : query"
            @input="onDcc ? onDccQueryInput($event) : onQueryInput($event)"
            type="search"
            class="search-input"
            placeholder="Search filenames…"
            :disabled="bulk !== null"
            :aria-label="onDcc ? 'Search DCC files by filename' : 'Search shares by filename'"
            @keydown.esc="onEscape"
          />
        </div>
        <!-- Not a kind chip: starred composes with a kind, and the chip row
             implies mutual exclusivity. -->
        <span v-if="!onDcc" class="btn-bar starred">
          <button
            class="star-filter"
            :aria-pressed="uploads.favoritesOnly"
            :disabled="bulk !== null"
            title="Show only starred uploads"
            aria-label="Show only starred uploads"
            @click="onToggleFavoritesFilter"
          >
            <StarIcon /><span class="label">Starred</span>
          </button>
          <button
            ref="selectEl"
            :aria-pressed="selecting"
            :disabled="bulk !== null"
            title="Select several"
            aria-label="Select several"
            @click="onToggleSelecting"
          >
            <SquareCheckIcon /><span class="label">Select</span>
          </button>
        </span>
      </div>
      <div class="kinds btn-bar" role="group" aria-label="Filter by type">
        <button
          v-for="k in KIND_CHIPS"
          :key="k.value ?? 'all'"
          :aria-pressed="activeKind === k.value"
          :disabled="bulk !== null"
          @click="onKind(k.value)"
        >
          {{ k.label }}
        </button>
      </div>
    </div>

    <div v-if="onDcc" class="grid-wrap">
      <DccFilesTab :query="dccQuery" :kind="dccKind" />
    </div>

    <p v-if="!onDcc && uploads.listError" class="error">{{ uploads.listError }}</p>
    <!-- A failed delete leaves the tile offering only the trash; this removes
         the row instead (#1289). -->
    <p v-if="!onDcc && actionError" class="error">
      {{ actionError }}
      <button
        v-if="failedDelete"
        class="link"
        :disabled="bulk !== null"
        @click="onForget(failedDelete)"
      >
        Remove it from the list instead
      </button>
    </p>

    <p v-if="!onDcc && bulkError" class="error">
      {{ bulkError }}
      <button
        v-if="failedTicked.length"
        class="link"
        :disabled="bulk !== null"
        @click="onForgetFailed"
      >
        Remove {{ failedTicked.length === 1 ? 'it' : 'them' }} from the list instead
      </button>
    </p>

    <div v-if="!onDcc && selecting" class="selection">
      <span class="count" aria-live="polite">{{ selectionLabel }}</span>
      <span class="btn-bar">
        <button :disabled="bulk !== null || allSelected" @click="onSelectAll">Select all</button>
        <button
          class="bad"
          :disabled="bulk !== null || deletingId !== null || selected.size === 0"
          @click="onBulkDelete"
        >
          <LoaderCircleIcon v-if="bulk" class="icon-spin" /><TrashIcon v-else />
          {{
            bulk
              ? `${bulk.doing} ${Math.min(bulk.done + 1, bulk.total)} of ${bulk.total}`
              : 'Delete'
          }}
        </button>
        <button :disabled="bulk !== null" @click="onToggleSelecting">Cancel</button>
      </span>
    </div>

    <div v-if="!onDcc" ref="listEl" class="grid-wrap" @scroll="onScroll">
      <ul v-if="recentRows.length" class="grid" :class="{ selecting }">
        <!-- While selecting, the whole tile is the tick, tombstones included. -->
        <li
          v-for="u in recentRows"
          :key="u.id"
          class="tile"
          :class="{ removed: u.removed, selected: selected.has(u.id) }"
          @click="selecting && onPick($event, u)"
        >
          <div v-if="u.removed" class="art art-icon" title="removed by moderation">
            <GavelIcon />
          </div>
          <!-- An <a href> although a left click opens the lightbox, so middle-click
               and ⌘/ctrl-click open the file in a new tab. -->
          <a
            v-else
            :href="u.url"
            target="_blank"
            rel="noreferrer noopener"
            class="art-link"
            :title="u.filename || u.url"
            @click="onArtClick($event, u)"
          >
            <img v-if="u.thumbnail_url" :src="u.thumbnail_url" class="art" alt="" loading="lazy" />
            <div v-else class="art art-icon">
              <component :is="iconForMime(u.mime)" />
            </div>
          </a>

          <!-- A state badge as well as a control: once set it stays visible
               instead of hiding until hover. -->
          <!-- A takedown keeps the star, so a starred tombstone still needs the
               button to clear it. -->
          <div
            v-if="!selecting && (!u.removed || u.favorite)"
            class="star-slot"
            :class="{ starred: u.favorite }"
          >
            <button
              class="act star"
              :class="{ on: u.favorite }"
              :disabled="starring.has(u.id)"
              :title="u.favorite ? 'unstar' : 'star for quick access'"
              :aria-label="u.favorite ? 'unstar' : 'star for quick access'"
              :aria-pressed="!!u.favorite"
              @click="onToggleStar(u)"
            >
              <StarIcon :class="{ 'icon-filled': u.favorite }" />
            </button>
          </div>

          <!-- Its click is handled by the li. -->
          <button
            v-if="selecting"
            class="act pick"
            role="checkbox"
            :aria-checked="selected.has(u.id)"
            :aria-label="`select ${u.filename || 'this share'}`"
            :disabled="bulk !== null"
          >
            <SquareCheckIcon v-if="selected.has(u.id)" /><SquareIcon v-else />
          </button>

          <div class="name" :title="u.filename || u.url">{{ u.filename || '(pasted)' }}</div>
          <div class="sub" :title="metaLine(u)">
            <template v-if="u.removed">Removed by moderation</template>
            <MetaLine v-else :parts="metaParts(u)" />
          </div>

          <!-- Last in the DOM so keyboard focus reaches the image before its controls. -->
          <div v-if="!selecting" class="actions">
            <!-- Delete only where the stored file can be destroyed (can_delete).
                 Every other row gets remove-from-list, which drops the record
                 and leaves the file (#1289). -->
            <button
              v-if="!u.removed && u.can_delete"
              class="act delete"
              :disabled="deletingId !== null"
              @click="onDelete(u)"
              title="delete file"
              aria-label="delete file"
            >
              <LoaderCircleIcon v-if="deletingId === u.id" class="icon-spin" />
              <TrashIcon v-else />
            </button>
            <!-- Not `.delete`: this one doesn't destroy anything, so it must not
                 hover the destructive red. -->
            <button
              v-else
              class="act forget"
              :disabled="deletingId !== null"
              @click="onForget(u)"
              title="remove from list"
              aria-label="remove from list"
            >
              <LoaderCircleIcon v-if="deletingId === u.id" class="icon-spin" />
              <ListXIcon v-else />
            </button>
            <!-- Gated on a mounted composer: the mobile shell opens this from the
                 buffer list, where there is none. -->
            <button
              v-if="!u.removed && uploads.canInsert"
              class="act insert"
              @click="onInsert(u)"
              title="add to message"
              aria-label="add to message"
            >
              <CornerRightDownIcon />
            </button>
            <button
              v-if="!u.removed"
              class="act copy"
              :class="{ copied: clipboard.isCopied(u.id) }"
              @click="onCopy(u)"
              :title="clipboard.isCopied(u.id) ? 'copied' : 'copy link'"
              :aria-label="clipboard.isCopied(u.id) ? 'copied' : 'copy link'"
            >
              <CheckIcon v-if="clipboard.isCopied(u.id)" />
              <CopyIcon v-else />
            </button>
          </div>
        </li>
      </ul>

      <!-- Also while there is more to page in: a bulk delete can empty the
           grid with older shares still on the server (#1599). -->
      <p v-else-if="(uploads.loading && !uploads.loaded) || refilling" class="empty">Loading…</p>
      <p v-else-if="uploads.loaded && isFiltered" class="empty">
        Nothing matches {{ filterDescription }}.
      </p>
      <p v-else-if="uploads.loaded" class="empty">
        Nothing shared yet. Paste, drop, or pick a file in the input.
      </p>
      <!-- The starred view is not paged, so a full response may be missing older ones. -->
      <p v-if="uploads.favoritesTruncated" class="empty small">
        Showing your {{ recentRows.length }} most recently starred shares.
      </p>
      <p v-if="uploads.loading && uploads.loaded && recentRows.length" class="empty small">
        Loading more…
      </p>
    </div>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import AppModal from '../AppModal.vue';
import DccFilesTab from '../DccFilesTab.vue';
import MetaLine from '../MetaLine.vue';
import { useUploadsStore } from '../../stores/uploads.js';
import type { UploadItem, UploadKind } from '../../stores/uploads.js';
import { useMediaViewer } from '../../composables/useMediaViewer.js';
import { useCopyFeedback } from '../../composables/useCopyFeedback.js';
import { formatRelative } from '../../utils/timestamp.js';
import { joinMeta, type MetaPart } from '../../utils/metaLine.js';
import { useDccStore } from '../../stores/dcc.js';
import { formatBytes } from '../../utils/formatBytes.js';
import { iconForMime } from '../../utils/uploaders.js';
import { mediaKindForUrl } from '../../utils/uploadHostMatch.js';
import { useImeSafeInput } from '../../composables/useImeSafeInput.js';
import {
  CheckIcon,
  CopyIcon,
  CornerRightDownIcon,
  GavelIcon,
  ListXIcon,
  LoaderCircleIcon,
  SearchIcon,
  SquareCheckIcon,
  SquareIcon,
  StarIcon,
  TrashIcon,
} from '@lucide/vue';

// Fields from GET /api/uploads that the store's UploadItem does not track.
interface UploadRow extends UploadItem {
  created_at?: string;
  byte_size?: number;
  width?: number;
  height?: number;
}

const KIND_CHIPS: Array<{ label: string; value: UploadKind | null }> = [
  { label: 'All', value: null },
  { label: 'Images', value: 'image' },
  { label: 'Video', value: 'video' },
  { label: 'Audio', value: 'audio' },
  { label: 'Text', value: 'text' },
];

const SEARCH_DEBOUNCE_MS = 250;

const props = withDefaults(defineProps<{ view?: 'shares' | 'dcc' }>(), { view: 'shares' });
const emit = defineEmits<{
  close: [];
}>();
const uploads = useUploadsStore();

const onDcc = computed(() => props.view === 'dcc');
const dcc = useDccStore();
// A secure-send pick (#1157) names the window: the pick's kind is shown nowhere else.
const title = computed(() => (onDcc.value && dcc.pick?.secure ? 'secure dcc' : props.view));
// The DCC window filters what it already holds, so it has its own search and chip.
const dccQuery = ref('');
const onDccQueryInput = useImeSafeInput(dccQuery);
const dccKind = ref<UploadKind | null>(null);
const activeKind = computed(() => (onDcc.value ? dccKind.value : uploads.kind));
// Not reactive()-wrapped: the refs are read in script, not the template.
const viewer = useMediaViewer();
const recentRows = computed(() => uploads.recent as UploadRow[]);
const listEl = ref<HTMLDivElement | null>(null);
const searchEl = ref<HTMLInputElement | null>(null);
const selectEl = ref<HTMLButtonElement | null>(null);
const clipboard = useCopyFeedback();
const deletingId = ref<number | null>(null);
const actionError = ref('');
const failedDelete = ref<UploadRow | null>(null);
// A set, not one id: stars on different tiles run concurrently, each guarding itself.
// A second tile would overwrite a lone id and re-enable the first mid-request,
// letting another click fire a duplicate toggle off the stale `u.favorite`.
const starring = ref(new Set<number>());

// Local so typing never waits on a round trip; pushed to the store on a debounce.
const query = ref(uploads.query);
const onQueryInput = useImeSafeInput(query);
let debounce: ReturnType<typeof setTimeout> | null = null;

const isFiltered = computed(() => Boolean(uploads.query || uploads.kind || uploads.favoritesOnly));
const filterDescription = computed(() => {
  const kindLabel = KIND_CHIPS.find((k) => k.value === uploads.kind)?.label.toLowerCase();
  // An empty starred view has to say "starred", or the message implies a search term.
  const scope = [uploads.favoritesOnly ? 'starred' : null, uploads.kind ? kindLabel : null]
    .filter(Boolean)
    .join(' ');
  if (uploads.query && scope) return `“${uploads.query}” in ${scope}`;
  if (uploads.query) return `“${uploads.query}”`;
  return scope || 'that filter';
});

watch(query, (next) => {
  if (debounce) clearTimeout(debounce);
  const trimmed = next.trim();
  // Skips a request the server would answer identically, including the one
  // onMounted's reset would otherwise schedule behind its own.
  if (trimmed === uploads.query) return;
  debounce = setTimeout(() => {
    void uploads.setFilters({ query: trimmed }).catch(() => {
      /* surfaced via store.listError */
    });
  }, SEARCH_DEBOUNCE_MS);
});

onMounted(() => {
  searchEl.value?.focus();
  if (onDcc.value) return;
  // A search left over from the last open would look like an empty list.
  void uploads.setFilters({ query: '', kind: null, favoritesOnly: false }).catch(() => {
    /* surfaced via store.listError */
  });
  query.value = '';
});

onBeforeUnmount(() => {
  if (debounce) clearTimeout(debounce);
});

// Escape clears a non-empty search; on an empty field it bubbles to AppModal and
// closes. The stop is conditional: `.stop` in the template would block the close.
function onEscape(event: KeyboardEvent) {
  const field = onDcc.value ? dccQuery : query;
  if (!field.value) return;
  event.stopPropagation();
  field.value = '';
}

function onKind(kind: UploadKind | null) {
  if (onDcc.value) {
    dccKind.value = kind;
    return;
  }
  if (uploads.kind === kind) return;
  void uploads.setFilters({ kind }).catch(() => {
    /* surfaced via store.listError */
  });
}

function onToggleFavoritesFilter() {
  void uploads.setFilters({ favoritesOnly: !uploads.favoritesOnly }).catch(() => {
    /* surfaced via store.listError */
  });
}

// The gallery is the viewable rows of the loaded result set, so the filters scope it.
const galleryItems = computed(() =>
  recentRows.value.filter(isViewable).map((u) => ({ url: u.url, filename: u.filename })),
);

function isViewable(u: UploadRow): boolean {
  return !u.removed && mediaKindForUrl(u.url) !== null;
}

function onArtClick(event: MouseEvent, u: UploadRow) {
  // While selecting, the tile's onPick handles the click.
  if (selecting.value) {
    event.preventDefault();
    return;
  }
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  if (!isViewable(u)) return;

  const items = galleryItems.value;
  const start = items.findIndex((i) => i.url === u.url);
  if (start < 0) return;

  event.preventDefault();
  viewer.openGallery(items, start);
}

// Pages more in near the end, or the gallery stops at the last loaded row.
watch(
  () => viewer.index.value,
  (i) => {
    if (!viewer.isOpen.value) return;
    if (i < galleryItems.value.length - 2) return;
    if (!uploads.hasMore || uploads.loading) return;
    void uploads.loadMore();
  },
);

// setItems keeps the viewer on the item it is showing.
watch(galleryItems, (items) => {
  if (viewer.isOpen.value) viewer.setItems(items);
});

function onScroll() {
  const el = listEl.value;
  if (!el || !uploads.hasMore || uploads.loading) return;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) {
    uploads.loadMore();
  }
}

// Keyed by id so only the copied tile ticks.
function onCopy(u: UploadRow) {
  void clipboard.copy(u.url, u.id);
}

function onInsert(u: UploadRow) {
  uploads.requestInsert(u.url);
  emit('close');
}

async function onToggleStar(u: UploadRow) {
  if (starring.value.has(u.id)) return;
  // Reassigned, not mutated, so the template's :disabled binding sees the change.
  starring.value = new Set(starring.value).add(u.id);
  // failedDelete clears with the error: left set, it would reappear beside a star
  // error and remove the wrong row.
  actionError.value = '';
  failedDelete.value = null;
  try {
    await uploads.setFavorite(u.id, !u.favorite);
  } catch (e: any) {
    actionError.value = e.message || 'could not update star';
  } finally {
    const next = new Set(starring.value);
    next.delete(u.id);
    starring.value = next;
  }
}

async function onDelete(u: UploadRow) {
  // One delete at a time: a second in flight would fight over the single deletingId.
  // The buttons are disabled while one runs; this covers the pre-render window.
  if (deletingId.value !== null || bulk.value) return;
  if (!confirm(`Delete "${u.filename || u.url}"? The file is removed from storage.`)) return;
  deletingId.value = u.id;
  actionError.value = '';
  failedDelete.value = null;
  try {
    await uploads.remove(u.id);
  } catch (e: any) {
    // The file was not destroyed: the row stays, with remove-from-list offered.
    actionError.value = e.message || 'delete failed';
    failedDelete.value = u;
  } finally {
    deletingId.value = null;
  }
}

// Removes the record only; the file stays (#1289). A tile offers this or onDelete,
// so they share deletingId.
async function onForget(u: UploadRow) {
  if (deletingId.value !== null || bulk.value) return;
  const what = u.filename || u.url;
  const note = u.removed
    ? ''
    : ' The file stays where it is; this only takes it off your uploads list.';
  if (!confirm(`Remove "${what}" from your uploads?${note}`)) return;
  deletingId.value = u.id;
  actionError.value = '';
  failedDelete.value = null;
  try {
    await uploads.forget(u.id);
  } catch (e: any) {
    actionError.value = e.message || 'could not remove';
  } finally {
    deletingId.value = null;
  }
}

// Bulk delete (#1599) does per row what its tile button would, one at a time, so
// a failure is one row's and the rest still go.

const selecting = ref(false);
// Reassigned, never mutated: a plain Set is not reactive.
const selected = ref(new Set<number>());
// Where a shift-click's range starts: the tile last ticked or unticked.
let anchorId: number | null = null;
const bulk = ref<{ done: number; total: number; doing: string } | null>(null);
const bulkError = ref('');
// Rows whose delete failed for a reason that will not pass; remove-from-list is
// offered for those still ticked.
const failedBulk = ref<number[]>([]);
const failedTicked = computed(() => failedBulk.value.filter((id) => selected.value.has(id)));
const refilling = ref(false);

const allSelected = computed(
  () => recentRows.value.length > 0 && recentRows.value.every((u) => selected.value.has(u.id)),
);
const selectionLabel = computed(() => `${selected.value.size} selected`);

function clearSelection() {
  selected.value = new Set();
  anchorId = null;
  failedBulk.value = [];
  bulkError.value = '';
}

// Refocuses selectEl: the bar's buttons unmount, and from <body> Escape would
// not reach the modal.
function leaveSelecting() {
  selecting.value = false;
  clearSelection();
  void nextTick(() => selectEl.value?.focus());
}

// No closing mid-run: the requests would carry on and failures would have
// nowhere to show.
function onClose() {
  if (bulk.value) return;
  emit('close');
}

function onToggleSelecting() {
  if (bulk.value) return;
  if (selecting.value) leaveSelecting();
  else selecting.value = true;
  clearSelection();
  // One error line at a time.
  actionError.value = '';
  failedDelete.value = null;
}

function onPick(event: MouseEvent, u: UploadRow) {
  if (bulk.value) return;
  const next = new Set(selected.value);
  const rows = recentRows.value;
  const from = anchorId == null ? -1 : rows.findIndex((r) => r.id === anchorId);
  const to = rows.findIndex((r) => r.id === u.id);
  if (event.shiftKey && from >= 0 && to >= 0) {
    // A range takes the state the click gives its own tile.
    const on = !next.has(u.id);
    for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
      if (on) next.add(rows[i]!.id);
      else next.delete(rows[i]!.id);
    }
  } else if (!next.delete(u.id)) {
    next.add(u.id);
  }
  anchorId = u.id;
  selected.value = next;
}

function onSelectAll() {
  selected.value = new Set(recentRows.value.map((u) => u.id));
}

// A row filtered out of view leaves the selection, so Delete never reaches a
// file the user cannot see.
watch(recentRows, (rows) => {
  if (selected.value.size === 0) return;
  const shown = new Set(rows.map((u) => u.id));
  const kept = [...selected.value].filter((id) => shown.has(id));
  if (kept.length !== selected.value.size) selected.value = new Set(kept);
});

const destroys = (u: UploadRow) => !u.removed && !!u.can_delete;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

async function onBulkDelete() {
  if (bulk.value || deletingId.value !== null) return;
  const rows = recentRows.value.filter((u) => selected.value.has(u.id));
  if (rows.length === 0) return;
  const files = rows.filter(destroys).length;
  const records = rows.length - files;
  const ask =
    files && records
      ? `Delete ${plural(files, 'file', 'files')} and remove ${plural(records, 'other', 'others')} from your uploads list? Deleted files are removed from storage.`
      : files
        ? `Delete ${plural(files, 'file', 'files')}? ${files === 1 ? 'It is' : 'They are'} removed from storage.`
        : `Remove ${plural(records, 'share', 'shares')} from your uploads list? The files stay where they are.`;
  if (!confirm(ask)) return;
  // A search typed and not yet sent would replace the grid mid-run; cancel it
  // and restore the field.
  if (debounce) {
    clearTimeout(debounce);
    debounce = null;
    query.value = uploads.query;
  }
  await runBulk(
    rows,
    (u) => (destroys(u) ? uploads.remove(u.id) : uploads.forget(u.id)),
    files ? DELETING : REMOVING,
  );
}

// Takes the rows a delete could not destroy off the list instead (#1289).
async function onForgetFailed() {
  if (bulk.value) return;
  const rows = recentRows.value.filter((u) => failedTicked.value.includes(u.id));
  if (rows.length === 0) return;
  if (
    !confirm(
      `Remove ${plural(rows.length, 'share', 'shares')} from your uploads list? The files stay where they are.`,
    )
  )
    return;
  await runBulk(rows, (u) => uploads.forget(u.id), REMOVING);
}

interface BulkWords {
  doing: string;
  done: string;
}
const DELETING: BulkWords = { doing: 'Deleting', done: 'deleted' };
const REMOVING: BulkWords = { doing: 'Removing', done: 'removed' };

// 429: the delete budget is spent, so the rest of the run would fail the same.
const throttled = (e: any) => e?.status === 429;
// 503 is transient for this row: no remove-from-list offer.
const passing = (e: any) => e?.status === 503;

async function runBulk(
  rows: UploadRow[],
  act: (u: UploadRow) => Promise<unknown>,
  words: BulkWords,
) {
  bulk.value = { done: 0, total: rows.length, doing: words.doing };
  bulkError.value = '';
  failedBulk.value = [];
  const failed: UploadRow[] = [];
  const offerable: number[] = [];
  const reasons: string[] = [];
  let stopped = '';
  let left = 0;
  for (const [i, u] of rows.entries()) {
    try {
      await act(u);
      const next = new Set(selected.value);
      next.delete(u.id);
      selected.value = next;
    } catch (e: any) {
      const reason = e?.message || 'failed';
      if (throttled(e)) {
        // What is left stays ticked for another go.
        stopped = reason;
        left = rows.length - i;
        break;
      }
      failed.push(u);
      if (!reasons.includes(reason)) reasons.push(reason);
      // Only a failed delete has the record-only exit.
      if (destroys(u) && !passing(e)) offerable.push(u.id);
    }
    bulk.value = { ...bulk.value, done: i + 1 };
  }
  bulk.value = null;
  const said: string[] = [];
  if (failed.length) {
    said.push(
      `${plural(failed.length, 'share', 'shares')} could not be ${words.done}: ${reasons.join('; ')}.`,
    );
  }
  if (left) {
    said.push(`Stopped with ${plural(left, 'share', 'shares')} not ${words.done}: ${stopped}.`);
  }
  bulkError.value = said.join(' ');
  failedBulk.value = offerable;
  // leaveSelecting clears bulkError, so it is put back after.
  if (selected.value.size === 0) {
    const error = bulkError.value;
    leaveSelecting();
    bulkError.value = error;
  }
  await refill();
}

// A run can leave the grid too short to scroll while the server has more, and
// only scrolling pages. Load until it scrolls or runs out.
async function refill() {
  if (!uploads.hasMore || refilling.value) return;
  refilling.value = true;
  try {
    for (;;) {
      await nextTick();
      const el = listEl.value;
      if (!el || !uploads.hasMore || uploads.loading || uploads.listError) break;
      if (el.scrollHeight > el.clientHeight + 160) break;
      const before = uploads.recent.length;
      await uploads.loadMore();
      if (uploads.recent.length === before) break;
    }
  } finally {
    refilling.value = false;
  }
}

// The uploader backend is left out: it is not actionable from here.
function metaParts(u: UploadRow): MetaPart[] {
  return [u.created_at && formatRelative(u.created_at), u.byte_size && formatBytes(u.byte_size)];
}
function metaLine(u: UploadRow): string {
  return joinMeta(metaParts(u));
}
</script>

<style scoped>
/* A margin, not a rule: matches .search-row in HighlightsModal / SearchModal. */
.filters {
  /* Shared vertical padding, so the three controls stand the same height. */
  --control-pad: var(--space-3);
  display: flex;
  gap: var(--space-4);
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: var(--space-6);
}
/* The flexible item in .filters. The 200px floor is here because .search must
   be free to shrink. */
.search-row {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  flex: 1;
  min-width: 200px;
}
.search {
  position: relative;
  flex: 1;
  min-width: 0;
  /* Shared by the icon's inset and the input's left padding. */
  --search-icon-inset: var(--space-5);
}
.search-icon {
  position: absolute;
  left: var(--search-icon-inset);
  top: 50%;
  transform: translateY(-50%);
  color: var(--fg-muted);
  pointer-events: none;
}
.search-input {
  width: 100%;
  padding: var(--control-pad) var(--space-5) var(--control-pad)
    calc(var(--search-icon-inset) + var(--icon-size) + 1ch);
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--fg);
  font: inherit;
}
.search-input:focus {
  outline: none;
  border-color: var(--accent);
}
/* Safari draws its own clear affordance on type=search; ours is Escape. */
.search-input::-webkit-search-decoration,
.search-input::-webkit-search-cancel-button {
  appearance: none;
}

.kinds > button,
.starred > button {
  padding-block: var(--control-pad);
}
.starred {
  /* Stretched to the field's height: on a phone the button holds only the icon,
     which is shorter than a text line. */
  flex: none;
  align-self: stretch;
}
.starred > button {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.starred > .star-filter[aria-pressed='true'] .lucide {
  color: var(--warn);
  fill: currentColor;
}
/* At phone width the label would push this onto its own row; the button keeps
   its aria-label. */
@media (max-width: 768px) {
  .starred > button {
    gap: 0;
  }
  .starred .label {
    display: none;
  }
}

.error {
  margin: var(--space-4) 0 0;
  color: var(--bad);
}
/* Muted so the red reason stays prominent. */
.error .link {
  background: none;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  padding: 0 var(--space-2);
}
.error .link:hover {
  color: var(--accent);
}

.grid-wrap {
  /* The negative margin puts the scrollbar against the card border; the padding
     realigns the tiles. */
  margin: 0 calc(-1 * var(--card-pad-x));
  padding: 0 var(--card-pad-x);
  overflow-y: auto;
  flex: 1;
  min-height: 0;
}
.grid {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  /* 180px so a picture is recognisable at a glance (#547); the server thumb is
     512px. auto-fill, not auto-fit: two results stay tile-sized. */
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: var(--space-6);
}
.tile {
  position: relative;
  min-width: 0;
}

.selection {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  flex-wrap: wrap;
  margin-bottom: var(--space-6);
}
.selection .count {
  color: var(--fg-muted);
  flex: 1;
}
.selection .btn-bar > button {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.grid.selecting .tile {
  cursor: pointer;
  /* A shift-click selects a range of tiles, not the text between them. */
  user-select: none;
}
.tile.selected .art {
  border-color: var(--accent);
  outline: 1px solid var(--accent);
}
/* Takes the star's corner while selecting. */
.pick {
  position: absolute;
  top: var(--space-2);
  left: var(--space-2);
}
.tile.selected .pick {
  color: var(--accent);
}
.art-link {
  display: block;
  line-height: 0;
}
.art {
  width: 100%;
  /* Square, matching the server thumbnail's centre cover-crop. */
  aspect-ratio: 1;
  object-fit: cover;
  background: var(--bg-soft);
  border: 1px solid var(--border);
}
.art-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fg-muted);
}
.art-icon {
  --icon-size: 2em;
}
.tile.removed .art {
  border-style: dashed;
}

.name {
  color: var(--fg);
  margin-top: var(--space-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sub {
  color: var(--fg-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tile.removed .name {
  color: var(--fg-muted);
}
.tile.removed .sub {
  color: var(--bad);
}

/* On the art: a button row under every tile would cost more height than the
   filename. Revealed on hover, always visible on touch. */
.actions {
  position: absolute;
  top: var(--space-2);
  right: var(--space-2);
  display: flex;
  gap: var(--space-2);
}
/* Opposite corner from .actions, so a filled star is always in the same place. */
.star-slot {
  position: absolute;
  top: var(--space-2);
  left: var(--space-2);
}
/* A solid chip, not --scrim: a dark translucent would put a --fg icon
   dark-on-dark in the light theme. */
.act {
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  font-size: var(--icon-md);
  line-height: 1;
  /* The iOS minimum touch target. */
  min-width: 44px;
  min-height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
}

@media (hover: hover) {
  .actions,
  .star-slot {
    opacity: 0;
    transition: opacity 0.12s ease;
  }
  .actions {
    gap: var(--space-1);
  }
  /* focus-within keeps the hover-only actions reachable by keyboard. */
  .tile:hover .actions,
  .tile:focus-within .actions,
  .tile:hover .star-slot,
  .tile:focus-within .star-slot {
    opacity: 1;
  }
  /* A starred tile keeps its star visible: it is the state readout. */
  .star-slot.starred {
    opacity: 1;
  }
  /* 44px chips would cover half a thumbnail for a pointer. */
  .act {
    min-width: 0;
    min-height: 0;
    padding: var(--space-2) var(--space-3);
  }
}
.act:hover {
  color: var(--fg);
}
.delete:hover {
  color: var(--bad);
}
.act:disabled {
  color: var(--fg-muted);
  cursor: default;
}
.copy.copied {
  color: var(--good);
}
/* Gold so a starred tile reads by colour: filled vs outline is too fine at 180px. */
.star.on {
  color: var(--warn);
}
.star.on:hover {
  color: var(--warn);
}

.empty {
  padding: var(--space-9) 0;
  color: var(--fg-muted);
  text-align: center;
}
.empty.small {
  padding: var(--space-4) 0;
}
</style>
