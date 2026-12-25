// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { ref } from 'vue';
import { defineStore } from 'pinia';
import { mimeMatchesKind, type UploadKind } from '../../../shared/uploadKinds.js';
import { UPLOADS_RESTRICTED } from '../../../shared/accountRestrictions.js';
import { useAuthStore } from './auth.js';
import { api, apiMultipart } from '../api.js';
import { uploadInChunks } from '../lib/chunkedUpload.js';
import { makeClientId } from '../utils/clientId.js';

// Callbacks that insert a URL into the composer; MessageInput subscribes while mounted.
const insertListeners = new Set<(url: string) => void>();
// Reactive mirror of the set's size (a plain Set can't be watched). With no listener, as on
// the mobile buffer list or a buffer with no composer, an insert does nothing.
const insertListenerCount = ref(0);
export function onInsertUrl(cb: (url: string) => void) {
  insertListeners.add(cb);
  insertListenerCount.value = insertListeners.size;
  return () => {
    const removed = insertListeners.delete(cb);
    insertListenerCount.value = insertListeners.size;
    return removed;
  };
}
function emitInsert(url: string) {
  for (const cb of insertListeners) {
    try {
      cb(url);
    } catch (_) {
      /* a listener's error must not stop the others */
    }
  }
}

const FAILURE_VISIBLE_MS = 10_000;
const PAGE_SIZE = 50;

// Mirrors the server's ceiling. The starred view is fetched whole: it is ordered by star
// time, which the id cursor can't page.
const FAVORITES_LIMIT = 200;
const UPLOAD_MENU_LIMIT = 24;

export type { UploadKind };

export type UploadMenuMode = 'favorites' | 'recent';

function uploadsUrl({
  q,
  kind,
  before,
  favorites,
  limit = PAGE_SIZE,
}: {
  q?: string;
  kind?: UploadKind | null;
  before?: number | null;
  favorites?: boolean;
  limit?: number;
}): string {
  // URLSearchParams, not concatenation: a filename search is arbitrary text with `&`, `#`, `+`.
  const params = new URLSearchParams({ limit: String(limit) });
  if (before != null) params.set('before', String(before));
  if (q) params.set('q', q);
  if (kind) params.set('kind', kind);
  if (favorites) params.set('favorites', '1');
  return `/api/uploads?${params}`;
}

// uploading: browser → server. processing: the server's pipeline, no percentage; entered when
// the browser leg ends, without waiting for a server frame. sending: server → provider, with a
// percentage only when the driver reports bytes (#545).
export type UploadPhase = 'uploading' | 'processing' | 'sending';

export interface UploadCurrent {
  // Correlates the server's progress frames, which fan out to every socket the user has open.
  token: string;
  phase: UploadPhase;
  // 0-100, the browser→server leg.
  progress: number;
  // 0-100 for the server→provider leg, or null when the driver can't report bytes.
  sentPercent: number | null;
  // Label of the uploader the server resolved ("Catbox"); null until the server says.
  destination: string | null;
  filename: string | null;
}

// Thumbnails from `upload-thumbnail` frames this session (#778), by upload id. A list fetch
// in flight when the frame arrived returns rows without one.
const lateThumbnails = new Map<number, string>();

function withLateThumbnails(items: UploadItem[]): UploadItem[] {
  if (lateThumbnails.size === 0) return items;
  for (const item of items) {
    if (item.thumbnail_url || item.removed) continue;
    const late = lateThumbnails.get(item.id);
    if (late) item.thumbnail_url = late;
  }
  return items;
}

export interface UploadProgressFrame {
  token: string;
  phase: 'processing' | 'sending';
  percent: number | null;
  destination: string | null;
}

export interface UploadItem {
  id: number;
  url: string;
  filename: string | null;
  mime: string | null;
  thumbnail_url?: string;
  // Moderated away by the hosted operator: the row is a tombstone and its bytes are gone.
  removed?: boolean;
  // Deleting this row destroys the stored bytes. Without it the row gets remove-from-list,
  // which leaves the file (#1289).
  can_delete?: boolean;
  favorite?: boolean;
}

export const useUploadsStore = defineStore('uploads', {
  state: () => ({
    current: null as UploadCurrent | null,
    failedAt: null as number | null, // epoch ms
    failedMessage: '',
    // Largest chunk an upload session takes (#650). null on a server without sessions, which
    // gets everything in one request.
    chunkBytes: null as number | null,
    // Instance ceiling bounding the user's own cap setting (#1131). null until a snapshot says.
    ceilingBytes: null as number | null,

    recent: [] as UploadItem[],
    cursor: null as number | null, // smallest id seen, used as `before=` for the next page
    hasMore: true,
    loaded: false,
    loading: false,
    listError: '',

    // Server-side filters (#547): the client holds only the pages it has scrolled. `recent` is
    // the filtered result, not the whole history.
    query: '',
    kind: null as UploadKind | null,
    favoritesOnly: false,
    // Bumped on every filter change; a response from a superseded request carries a stale
    // value and is dropped.
    generation: 0,

    // Separate from `recent`, which holds whatever the uploads browser is filtered to.
    menuItems: [] as UploadItem[],
    // The list `menuItems` holds.
    menuMode: 'favorites' as UploadMenuMode,
    // The list the user asked for. openMenu's fallback to 'recent' must not write here, or
    // it would latch after the first star.
    menuPreferredMode: 'favorites' as UploadMenuMode,
    menuLoading: false,
    menuError: '',
    // As `generation`, for menu loads.
    menuGeneration: 0,
  }),
  getters: {
    canInsert(): boolean {
      return insertListenerCount.value > 0;
    },
    favoritesTruncated(state): boolean {
      return state.favoritesOnly && state.recent.length >= FAVORITES_LIMIT;
    },
  },
  actions: {
    // `avatar` (#1189): the server crops it square, and its URL goes to the profile editor's
    // field, not the composer.
    async upload(
      file: File | Blob,
      filename: string | null = null,
      { avatar = false }: { avatar?: boolean } = {},
    ) {
      // The gate for callers that don't hide their upload buttons from a restricted account.
      if (!useAuthStore().canUpload) throw new Error(UPLOADS_RESTRICTED);
      if (this.current) return;
      const token = makeClientId();
      const fd = new FormData();
      const name = filename || (file instanceof File ? file.name : null) || 'upload';
      // Before the file: multer populates req.body as fields stream past.
      fd.append('progressToken', token);
      if (avatar) fd.append('purpose', 'avatar');
      fd.append('image', file, name);
      this.current = {
        token,
        phase: 'uploading',
        progress: 0,
        sentPercent: null,
        destination: null,
        filename: filename || (file instanceof File ? file.name : null) || null,
      };
      this.failedAt = null;
      this.failedMessage = '';
      const onProgress = (pct: number) => {
        if (!this.current) return;
        this.current.progress = pct;
        if (pct >= 100 && this.current.phase === 'uploading') {
          this.current.phase = 'processing';
        }
      };
      try {
        const result =
          this.chunkBytes != null && file.size > this.chunkBytes
            ? await uploadInChunks(file, {
                purpose: avatar ? 'avatar' : 'upload',
                filename: name,
                progressToken: token,
                onProgress,
                onSent: () => onProgress(100),
              })
            : await apiMultipart('/api/uploads', fd, { onProgress });
        if (!avatar) emitInsert(result.url);
        if (this.loaded) {
          // The server's mime comes from the magic bytes; file.type is the browser's guess.
          const mime: string | null = result.mime ?? (file.type || null);
          const isImage = typeof mime === 'string' && mime.startsWith('image/');
          const thumbnail_url =
            result.thumbnail_url || (isImage ? `/api/uploads/${result.id}/thumb` : undefined);
          const row: UploadItem = {
            id: result.id,
            url: result.url,
            // Falls back to `name`, which is what the server stores; search matches on this field.
            filename: filename || name,
            mime,
            can_delete: !!result.can_delete,
            ...(thumbnail_url ? { thumbnail_url } : {}),
          };
          // `recent` holds the filtered results (#547): insert only what the active filter
          // would return.
          if (this.matchesFilters(row)) this.recent.unshift(row);
        }
        return result;
      } catch (err: any) {
        this.failedAt = Date.now();
        this.failedMessage = err.message || 'upload failed';
        setTimeout(() => {
          if (this.failedAt && Date.now() - this.failedAt >= FAILURE_VISIBLE_MS - 50) {
            this.failedAt = null;
            this.failedMessage = '';
          }
        }, FAILURE_VISIBLE_MS);
        throw err;
      } finally {
        this.current = null;
      }
    },

    /**
     * A server progress frame (#545). Frames fan out to every socket, so one with another
     * upload's token is dropped, as is a delayed 'processing' arriving after 'sending'.
     */
    applyProgress(frame: UploadProgressFrame) {
      const cur = this.current;
      if (!cur || !frame?.token || frame.token !== cur.token) return;
      if (cur.phase === 'sending' && frame.phase === 'processing') return;

      cur.phase = frame.phase;
      if (frame.destination) cur.destination = frame.destination;
      cur.sentPercent = frame.phase === 'sending' ? (frame.percent ?? null) : null;
    },

    /** A thumbnail made after the upload answered: a video or audio poster (#778). */
    applyThumbnail(frame: { uploadId?: number; thumbnail_url?: string }) {
      if (typeof frame?.uploadId !== 'number' || typeof frame.thumbnail_url !== 'string') return;
      // Kept as well: a list response built before the thumbnail existed can land after
      // this frame.
      lateThumbnails.set(frame.uploadId, frame.thumbnail_url);
      for (const list of [this.recent, this.menuItems]) {
        const row = list.find((u) => u.id === frame.uploadId);
        if (row) row.thumbnail_url = frame.thumbnail_url;
      }
    },

    async uploadText(content: string, filename = 'message.txt') {
      // The server branches on text/plain and skips the sharp pipeline.
      const blob = new Blob([content], { type: 'text/plain' });
      return this.upload(blob, filename);
    },

    /**
     * Would the active filters have returned this row? Same rule as the server's WHERE
     * clause (shared/uploadKinds.ts).
     */
    matchesFilters(row: UploadItem): boolean {
      // A fresh upload is never starred, so it stays out of a starred-only view.
      if (this.favoritesOnly && !row.favorite) return false;
      if (this.kind && !mimeMatchesKind(row.mime, this.kind)) return false;
      if (!this.query) return true;
      return (row.filename || '').toLowerCase().includes(this.query.toLowerCase());
    },

    async setFilters({
      query,
      kind,
      favoritesOnly,
    }: {
      query?: string;
      kind?: UploadKind | null;
      favoritesOnly?: boolean;
    }) {
      if (query !== undefined) this.query = query;
      if (kind !== undefined) this.kind = kind;
      if (favoritesOnly !== undefined) this.favoritesOnly = favoritesOnly;
      // The old cursor points into the previous result sequence.
      this.cursor = null;
      this.hasMore = true;
      await this.loadRecent();
    },

    async loadRecent() {
      // No bail while a load is in flight: a filter change must supersede the request it
      // replaces.
      const gen = ++this.generation;
      this.loading = true;
      this.listError = '';
      try {
        const { items } = await api(
          uploadsUrl({
            q: this.query,
            kind: this.kind,
            favorites: this.favoritesOnly,
            limit: this.favoritesOnly ? FAVORITES_LIMIT : PAGE_SIZE,
          }),
        );
        if (gen !== this.generation) return;
        this.recent = withLateThumbnails(items || []);
        this.cursor = this.recent.length ? this.recent[this.recent.length - 1].id : null;
        this.hasMore = this.favoritesOnly ? false : this.recent.length === PAGE_SIZE;
        this.loaded = true;
      } catch (e: any) {
        if (gen !== this.generation) return;
        this.listError = e.message || 'failed to load uploads';
        throw e;
      } finally {
        // Only the current request owns the spinner.
        if (gen === this.generation) this.loading = false;
      }
    },

    async loadMore() {
      if (this.loading || !this.hasMore || this.cursor == null) return;
      const gen = this.generation;
      this.loading = true;
      try {
        // loadRecent sets hasMore=false for the starred view, so this should not run there;
        // the flag keeps a stray page from mixing in unstarred rows.
        const { items } = await api(
          uploadsUrl({
            q: this.query,
            kind: this.kind,
            favorites: this.favoritesOnly,
            before: this.cursor,
          }),
        );
        if (gen !== this.generation) return;
        this.recent.push(...withLateThumbnails(items || []));
        if (items && items.length) {
          this.cursor = items[items.length - 1].id;
          this.hasMore = items.length === PAGE_SIZE;
        } else {
          this.hasMore = false;
        }
      } catch (e: any) {
        if (gen !== this.generation) return;
        this.listError = e.message || 'failed to load more';
      } finally {
        if (gen === this.generation) this.loading = false;
      }
    },

    async remove(id: number) {
      await api(`/api/uploads/${id}`, { method: 'DELETE' });
      this.dropLocally(id);
    },

    // Takes a row off the list without touching its file (#1289).
    async forget(id: number) {
      await api(`/api/uploads/${id}/record`, { method: 'DELETE' });
      this.dropLocally(id);
    },

    dropLocally(id: number) {
      this.recent = this.recent.filter((u) => u.id !== id);
      this.menuItems = this.menuItems.filter((u) => u.id !== id);
    },

    /** Refetched on every open: uploads and stars also happen on other devices. */
    async loadMenu(mode?: UploadMenuMode): Promise<boolean> {
      const next = mode ?? this.menuMode;
      // Switching modes leaves two requests in flight, and the slower can land last.
      const gen = ++this.menuGeneration;
      this.menuLoading = true;
      this.menuError = '';
      try {
        const { items } = await api(
          uploadsUrl({ favorites: next === 'favorites', limit: UPLOAD_MENU_LIMIT }),
        );
        if (gen !== this.menuGeneration) return false;
        // The unfiltered list returns moderated rows as tombstones; inserting one would
        // paste a dead URL.
        this.menuItems = withLateThumbnails(
          ((items || []) as UploadItem[]).filter((u) => !u.removed),
        );
        // The mode moves with the rows it describes, not when the request is issued: a
        // failed switch must leave it alone (setFavorite branches on it).
        this.menuMode = next;
      } catch (e: any) {
        if (gen !== this.menuGeneration) return false;
        this.menuError = e.message || 'failed to load uploads';
      } finally {
        // Only the current request owns the spinner.
        if (gen === this.menuGeneration) this.menuLoading = false;
      }
      return gen === this.menuGeneration;
    },

    /** The only thing that moves the preference (see menuPreferredMode). */
    async selectMenuMode(mode: UploadMenuMode) {
      this.menuPreferredMode = mode;
      await this.loadMenu(mode);
    },

    /**
     * Shows the starred set, falling back to recent when nothing is starred. The fallback
     * does not write the preference, so it is re-decided on every open.
     */
    async openMenu() {
      // Bail if this load was superseded, or the fallback below could load 'recent' over
      // a mode the user just picked.
      if (!(await this.loadMenu(this.menuPreferredMode))) return;
      if (this.menuMode === 'favorites' && !this.menuItems.length && !this.menuError) {
        await this.loadMenu('recent');
      }
    },

    /**
     * Applied locally only after the server agrees: a failed optimistic star would show an
     * entry other devices never see.
     */
    async setFavorite(id: number, favorite: boolean) {
      await api(`/api/uploads/${id}/favorite`, { method: favorite ? 'PUT' : 'DELETE' });

      const row = this.recent.find((u) => u.id === id);
      if (row) row.favorite = favorite;
      const menuRow = this.menuItems.find((u) => u.id === id);
      if (menuRow) menuRow.favorite = favorite;

      // In 'recent' mode a star does not change membership.
      if (this.menuMode === 'favorites') {
        if (favorite) {
          // Front of the list, matching the server's most-recently-starred-first order.
          const known = row ?? menuRow;
          if (known)
            this.menuItems = [
              { ...known, favorite: true },
              ...this.menuItems.filter((u) => u.id !== id),
            ];
        } else {
          this.menuItems = this.menuItems.filter((u) => u.id !== id);
        }
      }

      if (!favorite && this.favoritesOnly) this.recent = this.recent.filter((u) => u.id !== id);
    },

    requestInsert(url: string) {
      emitInsert(url);
    },
  },
});
