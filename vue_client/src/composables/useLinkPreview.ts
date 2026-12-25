// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client half of link previews. Resolution is driven by message ingest (`primePreviews`),
// never by rendering; components only read, through `useLinkPreview`.

import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { api } from '../api.js';
import { previewableUrls, type PreviewToggles } from '../utils/previewUrls.js';

export type PreviewKind = 'image' | 'video' | 'audio' | 'page' | 'video-embed';

export interface LinkPreview {
  url: string;
  status: 'ok' | 'unavailable';
  kind: PreviewKind;
  title?: string;
  description?: string;
  siteName?: string;
  author?: string;
  /** Proxied bytes for direct media. Server-minted. */
  src?: string;
  /** Proxied card thumbnail. Server-minted. */
  thumb?: string;
  thumbWidth?: number;
  thumbHeight?: number;
  embedUrl?: string;
  mime?: string;
  expiresAt: string;
}

// Module-level: rows showing the same link share one entry, and it survives a row unmounting.
const cache = new Map<string, Ref<LinkPreview | null>>();

/**
 * URLs priming has already asked about. Separate from `cache`: `useLinkPreview` creates an
 * empty entry on read, so testing `cache.has` would let a render block priming.
 */
const asked = new Set<string>();

/** Bumped when a rendered row's height may change, so lists can hold their scroll anchor. */
export const previewRevision = ref(0);

/**
 * Call before a rendered preview changes height for a reason other than an answer landing
 * (a card dropping a picture that failed to load).
 */
export function previewLayoutChanging(): void {
  previewRevision.value++;
}

let queue = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** Server cap per request. */
const MAX_BATCH = 20;
/** Coalesces everything ingested in the same tick into one batch. */
const FLUSH_MS = 24;

/**
 * Deadline for one whole flush, across all its slices: slices are awaited sequentially, so a
 * per-slice bound would multiply. Above the server's 10s queue wait plus 30s resolve deadline.
 */
const RESOLVE_TIMEOUT_MS = 45_000;

async function flush(): Promise<void> {
  flushTimer = null;
  const urls = [...queue];
  queue = new Set();
  if (urls.length === 0) return;

  const deadline = Date.now() + RESOLVE_TIMEOUT_MS;
  for (let i = 0; i < urls.length; i += MAX_BATCH) {
    const slice = urls.slice(i, i + MAX_BATCH);
    try {
      const remaining = deadline - Date.now();
      // Budget spent: put the rest back in play without posting.
      if (remaining <= 0) throw new Error('resolve budget exhausted');
      // A real abort rather than `Promise.race`, which leaves the request running.
      // `AbortSignal.timeout` is not patched by vitest's fake timers.
      const abort = new AbortController();
      const abortTimer = setTimeout(() => abort.abort(), remaining);
      let res: { previews: LinkPreview[] };
      try {
        res = await api<{ previews: LinkPreview[] }>('/api/link-preview/resolve', {
          method: 'POST',
          body: { urls: slice },
          signal: abort.signal,
        });
      } finally {
        clearTimeout(abortTimer);
      }
      const answered = new Set<string>();
      for (const preview of res.previews ?? []) {
        const entry = cache.get(preview.url);
        if (entry) {
          answered.add(preview.url);
          if (entry.value == null) heldValues++;
          entry.value = preview;
          // Refresh recency: eviction walks the Map oldest-first. Delete-then-set re-inserts
          // the same Ref object, so identity is kept (#694).
          cache.delete(preview.url);
          cache.set(preview.url, entry);
          if (preview.status === 'ok') {
            retry.delete(preview.url);
          } else {
            armReask(preview.url, Date.parse(preview.expiresAt ?? ''));
          }
        }
      }
      // Reconciled against what was sent: a URL the server omits would otherwise stay in
      // `asked` with no `retry` entry, blank for good.
      for (const url of slice) if (!answered.has(url)) forgetForRetry(url);
      // Any path that moves a URL out of the pending set can open a reveal gate and grow a
      // row, so both revisions are bumped unconditionally. Eviction runs here, where values land.
      evictIfNeeded();
      previewRevision.value++;
      pendingRevision.value++;
      scheduleReask();
    } catch {
      // A failed resolve renders as no preview, with no error state.
      for (const url of slice) forgetForRetry(url);
      // `forgetForRetry` fails the gate open, so blocks waiting on this slice paint.
      previewRevision.value++;
      pendingRevision.value++;
      scheduleReask();
    }
  }
}

// The server does not cache transient failures (pool saturation, a resolve deadline) and stamps
// them with a ~15s `expiresAt` so a client comes back. Re-asking is timer-driven: rendering a
// row still cannot cause a fetch.

/**
 * When to ask again about a URL, and how many times it has been asked. `at: Infinity` means
 * asked and waiting for the answer.
 */
const retry = new Map<string, { at: number; tries: number }>();
let reaskTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Floor on the gap between re-asks, doubling per consecutive failure up to the ceiling. The
 * delay itself is the server's `expiresAt`; the floor binds only on the ~15s transient answer
 * and on a request that got no answer.
 */
const REASK_FLOOR_MS = 15_000;
const REASK_CEILING_MS = 5 * 60_000;

/**
 * Longest TTL that still means "come back". A longer one (the server's one-hour failure TTL)
 * is a verdict, re-asked only by a new priming pass.
 */
const VERDICT_TTL_MS = 60_000;

/** ±25%, matching the server's own jitter on the TTL it sends. */
function jitter(ms: number): number {
  return Math.round(ms * (0.75 + Math.random() * 0.5));
}

function armReask(url: string, expiresAtMs: number): void {
  const untilExpiry = Number.isFinite(expiresAtMs) ? expiresAtMs - Date.now() : 0;
  if (untilExpiry > VERDICT_TTL_MS) {
    retry.delete(url);
    return;
  }
  const tries = (retry.get(url)?.tries ?? 0) + 1;
  const floor = Math.min(REASK_CEILING_MS, REASK_FLOOR_MS * 2 ** (tries - 1));
  // Jittered so clients that lost the same saturation event do not return as one wave.
  retry.set(url, { at: Date.now() + jitter(Math.max(untilExpiry, floor)), tries });
}

/**
 * Put a URL back in play after an answer that wasn't one. The ref is kept: mounted rows hold
 * the Ref object, so an answer delivered into a fresh one would never reach them.
 */
function forgetForRetry(url: string): void {
  if (!cache.has(url)) return;
  asked.delete(url);
  armReask(url, NaN);
}

function scheduleReask(): void {
  if (reaskTimer !== null) {
    clearTimeout(reaskTimer);
    reaskTimer = null;
  }
  let earliest = Infinity;
  for (const { at } of retry.values()) earliest = Math.min(earliest, at);
  if (!Number.isFinite(earliest)) return;
  reaskTimer = setTimeout(() => runReask(), Math.max(0, earliest - Date.now()));
}

function runReask(): void {
  reaskTimer = null;
  const now = Date.now();
  let queued = false;
  for (const [url, state] of retry) {
    if (state.at > now) continue;
    // Guard only: `retry` is a subset of `cache`.
    if (!cache.has(url)) {
      // No bump: `previewPending` tests `retry` first, so the URL is already settled.
      retry.delete(url);
      continue;
    }
    // Parked as in-flight, not deleted: `tries` lives in this entry and drives the backoff.
    // Queued directly, bypassing the `asked` gate.
    retry.set(url, { at: Infinity, tries: state.tries });
    queue.add(url);
    queued = true;
  }
  if (queued && flushTimer === null) flushTimer = setTimeout(() => void flush(), FLUSH_MS);
  if (queued) pendingRevision.value++;
  scheduleReask();
}

/** Ceiling on cache entries holding a resolved value. */
const MAX_CACHE_ENTRIES = 2000;

/** Cache entries holding a value. Only `flush` assigns one; the map itself never shrinks. */
let heldValues = 0;

/**
 * Returns whether eviction blanked a held value, which changes a row's height and owes the
 * scroll anchor a re-pin. Nulls the value and keeps the Ref object, since mounted rows hold it
 * (#694). Only value-holders are reclaimed, so a pending URL is never evicted.
 */
function evictIfNeeded(): boolean {
  if (heldValues <= MAX_CACHE_ENTRIES) return false;
  let blanked = false;
  // Oldest-first: `Map` preserves insertion order.
  for (const [url, entry] of cache) {
    if (heldValues <= MAX_CACHE_ENTRIES) break;
    if (entry.value == null) continue; // already reclaimed, or never answered
    entry.value = null;
    heldValues--;
    blanked = true;
    // Re-open the URL to priming, so the next ingest refills this object.
    asked.delete(url);
    retry.delete(url);
  }
  return blanked;
}

/** Re-open entries whose server-side TTL has lapsed, so they can be asked about again. */
function dropIfExpired(url: string): void {
  const entry = cache.get(url);
  const expiresAt = entry?.value?.expiresAt;
  if (!expiresAt) return;
  if (Date.parse(expiresAt) > Date.now()) return;
  // The ref stays because mounted rows hold it; the `retry` entry stays because `tries` is the
  // backoff record. The stale value keeps rendering until refreshed.
  asked.delete(url);
}

function entryFor(url: string): Ref<LinkPreview | null> {
  let entry = cache.get(url);
  if (!entry) {
    entry = ref<LinkPreview | null>(null);
    cache.set(url, entry);
  }
  return entry;
}

/**
 * Ask the server about every previewable URL in a batch of message bodies. Called at ingest,
 * so a row's preview is usually known by its first paint. Returns immediately.
 */
export function primePreviews(
  texts: readonly (string | null | undefined)[],
  toggles: PreviewToggles,
): void {
  if (!toggles.inlineMedia && !toggles.linkPreviews) return;
  let queued = false;
  for (const text of texts) {
    for (const url of previewableUrls(text, toggles)) {
      dropIfExpired(url);
      if (asked.has(url)) continue;
      asked.add(url);
      entryFor(url);
      queue.add(url);
      queued = true;
    }
  }
  if (queued && flushTimer === null) flushTimer = setTimeout(() => void flush(), FLUSH_MS);
  const evictionBlanked = evictIfNeeded();
  // Conditional: this runs for every live message, and every mounted `MessageAttachments`
  // subscribes to this ref. Eviction is not a term: it never opens a reveal gate (#694).
  if (queued) pendingRevision.value++;
  // Eviction blanks a rendered card, so the scroll anchor needs a re-pin.
  if (evictionBlanked) previewRevision.value++;
}

/**
 * The preview for `url`, if one is known. Never triggers a fetch: a URL nobody primed gets a
 * permanently-null ref.
 */
export function useLinkPreview(url: string): Ref<LinkPreview | null> {
  return entryFor(url);
}

// `MessageAttachments` holds a message's attachment block back until every URL in it has
// settled, so its arrangement is decided once.

/**
 * Bumped whenever a URL enters or leaves the set awaiting an answer. The one reactive handle
 * onto `queue`, `asked` and `retry`, which are plain collections.
 */
const pendingRevision = ref(0);

/**
 * Whether an answer is still expected for `url`. Fails open: the consumer withholds a whole
 * attachment block while this is true, so only a request in flight counts. A URL nobody
 * primed, or one waiting on a re-ask, is settled.
 */
function previewPending(url: string): boolean {
  if (cache.get(url)?.value != null) return false;
  // Before `queue`/`asked`: `runReask` re-queues a URL it retries, and that must not re-hide a
  // block already on screen.
  if (retry.has(url)) return false;
  return queue.has(url) || asked.has(url);
}

export function usePreviewsSettled(urls: Ref<readonly string[]>): ComputedRef<boolean> {
  return computed(() => {
    // The computed's only dependency on the pending set: `previewPending` reads plain Sets and
    // Maps.
    void pendingRevision.value;
    return urls.value.every((url) => !previewPending(url));
  });
}

/** Test-only: drop everything so a suite starts from a known state. */
export function resetLinkPreviewCache(): void {
  previewRevision.value = 0;
  pendingRevision.value = 0;
  cache.clear();
  heldValues = 0;
  asked.clear();
  retry.clear();
  queue = new Set();
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  // A pending timer holds the event loop open.
  if (reaskTimer !== null) {
    clearTimeout(reaskTimer);
    reaskTimer = null;
  }
}
