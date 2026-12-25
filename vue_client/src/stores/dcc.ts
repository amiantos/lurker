// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client store for DCC transfers, kept files and the XDCC queue. Mirrors the
// server's dcc_transfers rows: loaded from GET /api/dcc, then kept current by
// `dcc-transfer` WS frames.

import { defineStore } from 'pinia';
import { api } from '../api.js';
import { uploadInChunks } from '../lib/chunkedUpload.js';
import { formatBytes } from '../utils/formatBytes.js';
import { useConfigStore } from './config.js';
import { useToastsStore } from './toasts.js';
import { useBuffersStore } from './buffers.js';

export { describePacks } from '../../../shared/xdcc.js';

// Mirror of the server DccTransferState union (db/dccTransfers.ts), kept in
// sync by hand.
export type DccState =
  | 'queued'
  | 'requested'
  | 'pending_approval'
  | 'connecting'
  | 'receiving'
  | 'stalled'
  | 'verifying'
  | 'offered'
  | 'sending'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'cancelled';

// How a completed transfer verified against the filename CRC32. Only
// meaningful once `completed`.
export type DccCrcStatus = 'ok' | 'mismatch' | 'absent' | 'unverified';

// The subset of the server row the UI reads.
export interface DccTransfer {
  id: number;
  /** Null once the network was deleted: the row and its file stay (#1125). */
  network_id: number | null;
  peer_nick: string;
  /** For a send, received_bytes is what the peer has confirmed. */
  direction: 'recv' | 'send';
  filename: string;
  advertised_size: number;
  received_bytes: number;
  state: DccState;
  crc_status: DccCrcStatus | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  /** 1 for a transfer over TLS, KVIrc's SSEND (#1157). */
  secure?: number;
  /** When the user deleted the received file from the server (#1125). */
  file_deleted_at?: string | null;
  /** Non-null while this row owns a file on the server. Used only as that
   *  signal: the path itself is never shown. */
  destination_path?: string | null;
  /** The kept file a completed receive produced, or the one a send sends (#1133). */
  file_id?: number | null;
  /** The XDCC pack number (#1085). */
  pack?: number | null;
  /** Its place in the bot's queue; the lowest queued goes next. */
  queue_seq?: number | null;
  /** 2 on the queue's one automatic retry. */
  attempt?: number;
  /** When the bot first answered the request: it has us in its own queue. */
  bot_acked_at?: string | null;
}

/** A file the account keeps on the server (#1133): a completed receive, or
 *  one uploaded to send (#1086). */
export interface DccFile {
  id: number;
  name: string;
  size: number;
  origin: 'received' | 'uploaded';
  created_at: string;
  /** The transfer that received it, and from whom on which network. */
  transfer_id: number | null;
  peer_nick: string | null;
  network_id: number | null;
  /** How a received file checked out (#1082); null for an upload. */
  crc_status: DccCrcStatus | null;
}

/** Who the DCC window is picking a file for: `/dcc send <nick>` with no file
 *  (#1086). */
export interface DccSendPick {
  networkId: number;
  nick: string;
  passive: boolean;
  /** Over TLS, KVIrc's SSEND (#1157). Absent means plain. */
  secure?: boolean;
}

/** What GET /api/dcc/config says this account may do. */
export interface DccAccountConfig {
  chat: boolean;
  receive: boolean;
  send: boolean;
  /** Whether an offer can be active; without it a file send goes passive. */
  canListen?: boolean;
  /** What the account's DCC files may take, null for no limit (#1125). */
  limitBytes?: number | null;
}

// Resolves `/dcc send <nick> <file>` (#1086): an exact name, the newest if
// several match, else the id with or without its `#`.
export function findDccFile(files: readonly DccFile[], ref: string): DccFile | null {
  const named = files.filter((f) => f.name === ref).toSorted((a, b) => b.id - a.id);
  if (named.length) return named[0];
  const m = /^#?(\d+)$/.exec(ref);
  return m ? (files.find((f) => f.id === Number(m[1])) ?? null) : null;
}

export function keptFileUrl(id: number): string {
  return `/api/dcc/files/${id}/file`;
}

export const ACTIVE_STATES: ReadonlySet<DccState> = new Set([
  'queued',
  'requested',
  'pending_approval',
  'connecting',
  'receiving',
  'stalled',
  'verifying',
  'offered',
  'sending',
]);

// A row never leaves a terminal state; applyTransfer drops a snapshot that
// would rewind one.
const TERMINAL_STATES: ReadonlySet<DccState> = new Set([
  'completed',
  'failed',
  'rejected',
  'cancelled',
]);

// Includes pending_approval: cancelling an offer declines it.
export function isCancellable(t: DccTransfer): boolean {
  return ACTIVE_STATES.has(t.state);
}

// Clamped to 0–100: a bot can over-send.
export function percentReceived(t: DccTransfer): number {
  if (!t.advertised_size || t.advertised_size <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((t.received_bytes / t.advertised_size) * 100)));
}

// Whether a finished transfer holds partial bytes that are not a kept file
// (#1133). A path with nothing received is only a reservation. Clearing it
// deletes the bytes, so it needs the user's consent.
export function holdsPartial(t: DccTransfer): boolean {
  return hasFile(t) && t.file_id == null && t.received_bytes > 0;
}

// Whether a finished transfer owns a file on the server (#1125): a completed
// one, or a partial from a failure or cancel.
export function hasFile(t: DccTransfer): boolean {
  return !ACTIVE_STATES.has(t.state) && !!t.destination_path;
}

export function inFlight(t: DccTransfer): boolean {
  return ACTIVE_STATES.has(t.state) && t.state !== 'pending_approval';
}

// A queued pack that ended without its file (#1085).
export function retryable(t: DccTransfer): boolean {
  return (
    t.pack != null && t.direction === 'recv' && (t.state === 'failed' || t.state === 'stalled')
  );
}

// Whether two nicks on a network are one peer, as the buffers store's findDm
// resolves them.
export function samePeer(networkId: number | null, a: string, b: string): boolean {
  if (a === b) return true;
  if (networkId != null) {
    const buffers = useBuffersStore();
    const da = buffers.findDm(networkId, a);
    const db = buffers.findDm(networkId, b);
    if (da && db) return da === db;
  }
  return a.toLowerCase() === b.toLowerCase();
}

// Bytes per second over recent progress frames, and the seconds left at that
// rate.
export interface DccRate {
  bps: number;
  etaSeconds: number | null;
}

// "1h 4m", "5m", "40s".
export function formatEta(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return `${s}s`;
}

export function dccFileUrl(id: number): string {
  return `/api/dcc/${id}/file`;
}

// The download is checked with a HEAD, which carries no body, so the server's
// reasons are restated here by status.
const DOWNLOAD_REFUSALS: Record<number, string> = {
  // Downloads need only the instance switch, never a grant.
  403: 'DCC is turned off on this server',
  404: 'transfer not found',
  409: 'transfer is not complete',
  410: 'file is no longer on the server',
};

type DccAction = 'accept' | 'reject' | 'cancel';

// Shared in-flight request, so concurrent loads see the same rows.
// Module-local so Pinia state stays serializable.
let inflightLoad: Promise<DccTransfer[]> | null = null;
// Transfer frames that land while the list loads, reapplied on top of it: the
// response may predate them.
let transfersMissed: DccTransfer[] = [];
// Transfers cleared from the list (#1133). Ids are never reused, so a late row
// for one is dropped.
const clearedIds = new Set<number>();
let inflightFiles: Promise<DccFile[]> | null = null;
// Frames that land while the files list loads, reapplied on top of it. A
// number is a deletion.
let filesMissed: Array<DccFile | number> = [];
// Last progress sample per transfer, for speed and time left.
const progressSamples = new Map<number, { at: number; bytes: number }>();
// Offer toast id by transfer id (#1085), so the toast is dismissed when the
// offer is answered anywhere.
const offerToasts = new Map<number, number>();
// Offers put off with Later: their toast does not return on resync.
const offersPutOff = new Set<number>();

// HEAD first: a refusal handed to the browser is saved as a .json file of the
// error, or without `download` navigates the app to it.
async function saveThroughBrowser(url: string, refusals: Record<number, string>): Promise<void> {
  try {
    await api(url, { method: 'HEAD' });
  } catch (e: any) {
    throw new Error(refusals[e?.status] || e?.message || 'download failed', { cause: e });
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  a.click();
}

const KEPT_DOWNLOAD_REFUSALS: Record<number, string> = {
  403: 'DCC is turned off on this server',
  404: 'file not found',
  410: 'file is no longer on the server',
};

export const useDccStore = defineStore('dcc', {
  state: () => ({
    transfers: [] as DccTransfer[],
    loaded: false,
    loading: false,
    listError: '',
    panelOpen: false,
    // Newest first (#1133).
    files: [] as DccFile[],
    filesLoaded: false,
    filesLoading: false,
    filesError: '',
    fileBusy: {} as Record<number, boolean>,
    fileError: {} as Record<number, string>,
    // Per-transfer action in flight.
    busy: {} as Record<number, boolean>,
    actionError: {} as Record<number, string>,
    clearing: false,
    clearError: '',
    // From /api/dcc/config; null until asked (#1086).
    account: null as DccAccountConfig | null,
    rates: {} as Record<number, DccRate>,
    // Set while the DCC window is picking a file to send (#1086).
    pick: null as DccSendPick | null,
    // A file being uploaded; percent is 0–100.
    uploading: null as { name: string; percent: number } | null,
    uploadError: '',
  }),
  getters: {
    hasAny: (s): boolean => s.transfers.length > 0 || s.files.length > 0,
    canSend: (s): boolean => useConfigStore().features.dcc && !!s.account?.send,
    // Accepting an offered chat is gated the same way, server-side.
    canChat: (s): boolean => useConfigStore().features.dcc && !!s.account?.chat,
    // DCC runs here, and the account has a grant or something left from before
    // one was removed.
    hasDcc(s): boolean {
      if (!useConfigStore().features.dcc) return false;
      const a = s.account;
      return !!(a && (a.chat || a.receive || a.send)) || this.hasAny;
    },
    // Also true while the window is open, so it is never left without its entry.
    entryShown(): boolean {
      return this.hasDcc || this.panelOpen;
    },
    pendingCount: (s): number => s.transfers.filter((t) => t.state === 'pending_approval').length,
  },
  actions: {
    async load(): Promise<DccTransfer[]> {
      if (inflightLoad) return inflightLoad;
      this.loading = true;
      this.listError = '';
      transfersMissed = [];
      inflightLoad = (async () => {
        try {
          const { transfers } = await api<{ transfers: DccTransfer[] }>('/api/dcc');
          this.transfers = (transfers || [])
            .filter((t) => !clearedIds.has(t.id))
            .toSorted((a, b) => b.id - a.id);
          const missed = transfersMissed;
          transfersMissed = [];
          for (const t of missed) this.applyTransfer(t);
          this.syncOfferToasts();
          this.loaded = true;
          return this.transfers;
        } catch (e: any) {
          this.listError = e?.message || 'failed to load transfers';
          throw e;
        } finally {
          this.loading = false;
          inflightLoad = null;
        }
      })();
      return inflightLoad;
    },

    // WS frames and POST responses are unordered, so a stale snapshot can arrive
    // after a newer one: a terminal row never rewinds to an active state.
    applyTransfer(t: DccTransfer): void {
      if (!t || typeof t.id !== 'number' || clearedIds.has(t.id)) return;
      if (inflightLoad) transfersMissed.push(t);
      const idx = this.transfers.findIndex((x) => x.id === t.id);
      if (idx >= 0) {
        if (TERMINAL_STATES.has(this.transfers[idx].state) && !TERMINAL_STATES.has(t.state)) return;
        this.transfers[idx] = t;
      } else {
        const at = this.transfers.findIndex((x) => x.id < t.id);
        if (at === -1) this.transfers.push(t);
        else this.transfers.splice(at, 0, t);
      }
      this.sampleProgress(t);
      this.syncOfferToast(t);
    },

    // Smoothed, so one slow checkpoint does not swing the estimate.
    sampleProgress(t: DccTransfer): void {
      const moving = t.state === 'receiving' || t.state === 'sending';
      if (!moving) {
        progressSamples.delete(t.id);
        delete this.rates[t.id];
        return;
      }
      const now = Date.now();
      const prev = progressSamples.get(t.id);
      progressSamples.set(t.id, { at: now, bytes: t.received_bytes });
      if (!prev || t.received_bytes < prev.bytes || now - prev.at < 500) return;
      const instant = ((t.received_bytes - prev.bytes) * 1000) / (now - prev.at);
      const old = this.rates[t.id]?.bps;
      const bps = old == null ? instant : old * 0.6 + instant * 0.4;
      const left = t.advertised_size - t.received_bytes;
      this.rates[t.id] = { bps, etaSeconds: bps > 0 && left > 0 ? left / bps : null };
    },

    // A pending offer has a toast (#1085), dismissed once the offer is answered
    // anywhere. Later only hides the toast.
    syncOfferToast(t: DccTransfer): void {
      const toasts = useToastsStore();
      const shown = offerToasts.get(t.id);
      if (t.state !== 'pending_approval') {
        if (shown != null) {
          toasts.dismiss(shown);
          offerToasts.delete(t.id);
        }
        return;
      }
      // The toasts can be cleared from under this map (a sign-out); the offer
      // then needs a new one.
      if (shown != null && toasts.items.some((x) => x.id === shown)) return;
      if (t.direction !== 'recv' || offersPutOff.has(t.id)) return;
      const size = t.advertised_size > 0 ? ` · ${formatBytes(t.advertised_size)}` : '';
      const toastId = toasts.push({
        kind: 'notify',
        // An SSEND (#1157) says so where the user decides, not only in the row.
        title: `${t.secure ? 'Secure DCC file' : 'DCC file'} from ${t.peer_nick}`,
        body: `${t.filename}${size}`,
        networkId: t.network_id ?? undefined,
        target: t.peer_nick,
        ttlMs: 0,
        dismissible: false,
        actions: [
          {
            label: 'Accept',
            tone: 'good',
            onClick: () => {
              offerToasts.delete(t.id);
              this.accept(t.id).catch(() => this.open());
            },
          },
          {
            label: 'Decline',
            tone: 'bad',
            onClick: () => {
              offerToasts.delete(t.id);
              this.reject(t.id).catch(() => this.open());
            },
          },
          { label: 'Later', tone: 'muted', onClick: () => offersPutOff.add(t.id) },
        ],
      });
      offerToasts.set(t.id, toastId);
    },

    // Reconciles toasts with the list: one per pending offer, none for an offer
    // answered while this tab was not listening.
    syncOfferToasts(): void {
      const byId = new Map(this.transfers.map((t) => [t.id, t]));
      for (const id of offerToasts.keys()) {
        const t = byId.get(id);
        if (!t || t.state !== 'pending_approval') {
          useToastsStore().dismiss(offerToasts.get(id)!);
          offerToasts.delete(id);
        }
      }
      for (const t of this.transfers) if (t.state === 'pending_approval') this.syncOfferToast(t);
    },

    // Sign-out: sticky toasts would otherwise stay on the next account's screen,
    // bound to this account's transfers.
    dropOfferToasts(): void {
      const toasts = useToastsStore();
      for (const id of offerToasts.values()) toasts.dismiss(id);
      offerToasts.clear();
      offersPutOff.clear();
    },

    async queueXdcc(networkId: number, bot: string, packs: number[]): Promise<DccTransfer[]> {
      const { transfers } = await api<{ transfers: DccTransfer[] }>('/api/dcc/xdcc', {
        method: 'POST',
        body: { networkId, nick: bot, packs },
      });
      for (const t of transfers || []) this.applyTransfer(t);
      return transfers || [];
    },

    // `packs` null removes all of them.
    async unqueueXdcc(networkId: number, bot: string, packs: number[] | null): Promise<number> {
      this.clearError = '';
      try {
        const { removed } = await api<{ removed: number }>('/api/dcc/xdcc/remove', {
          method: 'POST',
          body: { networkId, nick: bot, packs },
        });
        return removed;
      } catch (e: any) {
        this.clearError = e?.message || 'could not take the packs out';
        throw e;
      }
    },

    // Creates a new row at the front of its bot's queue.
    async retry(id: number): Promise<DccTransfer> {
      return this.changeRow(id, `/api/dcc/${id}/retry`, 'POST', 'retry failed');
    },

    async accept(id: number): Promise<DccTransfer> {
      return this.act(id, 'accept');
    },
    async reject(id: number): Promise<DccTransfer> {
      return this.act(id, 'reject');
    },
    async cancel(id: number): Promise<DccTransfer> {
      return this.act(id, 'cancel');
    },

    async act(id: number, action: DccAction): Promise<DccTransfer> {
      return this.changeRow(id, `/api/dcc/${id}/${action}`, 'POST', `${action} failed`);
    },

    // The row stays, marked deleted (#1125).
    async deleteFile(id: number): Promise<DccTransfer> {
      return this.changeRow(id, dccFileUrl(id), 'DELETE', 'delete failed');
    },

    // The file stays in Files (#1133). Without `deletePartial` the server
    // refuses a row holding a partial (409, `partial: true`).
    async clearTransfer(id: number, deletePartial = false): Promise<void> {
      this.busy[id] = true;
      delete this.actionError[id];
      try {
        await api(`/api/dcc/${id}${deletePartial ? '?partial=delete' : ''}`, { method: 'DELETE' });
        this.dropTransfers([id]);
      } catch (e: any) {
        this.actionError[id] = e?.message || 'clear failed';
        throw e;
      } finally {
        delete this.busy[id];
      }
    },

    // Skips transfers still holding a partial.
    async clearFinished(): Promise<number> {
      this.clearing = true;
      this.clearError = '';
      try {
        const { ids } = await api<{ ids: number[] }>('/api/dcc/clear', { method: 'POST' });
        this.dropTransfers(ids || []);
        return ids?.length ?? 0;
      } catch (e: any) {
        this.clearError = e?.message || 'clear failed';
        throw e;
      } finally {
        this.clearing = false;
      }
    },

    dropTransfers(ids: number[]): void {
      for (const id of ids) clearedIds.add(id);
      this.transfers = this.transfers.filter((t) => !clearedIds.has(t.id));
      this.syncOfferToasts();
      for (const id of ids) {
        delete this.busy[id];
        delete this.actionError[id];
      }
    },

    // A request that answers with the transfer's authoritative row.
    async changeRow(
      id: number,
      url: string,
      method: 'POST' | 'DELETE',
      fallback: string,
    ): Promise<DccTransfer> {
      this.busy[id] = true;
      delete this.actionError[id];
      try {
        const { transfer } = await api<{ transfer: DccTransfer }>(url, { method });
        if (transfer) this.applyTransfer(transfer);
        return transfer;
      } catch (e: any) {
        this.actionError[id] = e?.message || fallback;
        throw e;
      } finally {
        delete this.busy[id];
      }
    },

    async download(id: number): Promise<void> {
      this.busy[id] = true;
      delete this.actionError[id];
      try {
        await saveThroughBrowser(dccFileUrl(id), DOWNLOAD_REFUSALS);
      } catch (e: any) {
        this.actionError[id] = e.message;
        throw e;
      } finally {
        delete this.busy[id];
      }
    },

    async loadFiles(): Promise<DccFile[]> {
      if (inflightFiles) return inflightFiles;
      this.filesLoading = true;
      this.filesError = '';
      filesMissed = [];
      inflightFiles = (async () => {
        try {
          const { files } = await api<{ files: DccFile[] }>('/api/dcc/files');
          this.files = (files || []).toSorted((a, b) => b.id - a.id);
          const missed = filesMissed;
          filesMissed = [];
          for (const op of missed) {
            if (typeof op === 'number') this.dropFile(op);
            else this.applyFile(op);
          }
          this.filesLoaded = true;
          return this.files;
        } catch (e: any) {
          this.filesError = e?.message || 'failed to load files';
          throw e;
        } finally {
          this.filesLoading = false;
          inflightFiles = null;
        }
      })();
      return inflightFiles;
    },

    applyFile(f: DccFile): void {
      if (!f || typeof f.id !== 'number') return;
      if (inflightFiles) filesMissed.push(f);
      const idx = this.files.findIndex((x) => x.id === f.id);
      if (idx >= 0) {
        this.files[idx] = f;
        return;
      }
      const at = this.files.findIndex((x) => x.id < f.id);
      if (at === -1) this.files.push(f);
      else this.files.splice(at, 0, f);
    },

    dropFile(id: number): void {
      if (inflightFiles) filesMissed.push(id);
      this.files = this.files.filter((f) => f.id !== id);
      delete this.fileBusy[id];
      delete this.fileError[id];
    },

    async downloadKeptFile(id: number): Promise<void> {
      this.fileBusy[id] = true;
      delete this.fileError[id];
      try {
        await saveThroughBrowser(keptFileUrl(id), KEPT_DOWNLOAD_REFUSALS);
      } catch (e: any) {
        this.fileError[id] = e.message;
        throw e;
      } finally {
        delete this.fileBusy[id];
      }
    },

    // The receiving transfer stays, marked deleted; its new row arrives as a
    // `dcc-transfer` frame.
    async deleteKeptFile(id: number): Promise<void> {
      this.fileBusy[id] = true;
      delete this.fileError[id];
      try {
        await api(`/api/dcc/files/${id}`, { method: 'DELETE' });
        this.dropFile(id);
      } catch (e: any) {
        this.fileError[id] = e?.message || 'delete failed';
        throw e;
      } finally {
        delete this.fileBusy[id];
      }
    },

    // Asked on every panel open, so a changed grant shows the next time.
    async loadAccount(): Promise<DccAccountConfig | null> {
      try {
        this.account = await api<DccAccountConfig>('/api/dcc/config');
      } catch {
        // The send controls stay hidden; the actions say why if used anyway.
      }
      return this.account;
    },

    // Resolves with the transfer in `offered` (#1086); later states arrive as
    // live frames.
    async sendFile(
      networkId: number,
      nick: string,
      fileId: number,
      passive = false,
      secure = false,
    ): Promise<DccTransfer> {
      this.fileBusy[fileId] = true;
      delete this.fileError[fileId];
      try {
        const { transfer } = await api<{ transfer: DccTransfer }>('/api/dcc/send', {
          method: 'POST',
          body: { networkId, nick, fileId, passive, secure },
        });
        this.applyTransfer(transfer);
        return transfer;
      } catch (e: any) {
        this.fileError[fileId] = e?.message || 'send failed';
        throw e;
      } finally {
        delete this.fileBusy[fileId];
      }
    },

    // Chunked through an upload session (#650), so no proxy limit caps it.
    async uploadFile(file: File): Promise<DccFile> {
      this.uploading = { name: file.name, percent: 0 };
      this.uploadError = '';
      try {
        const { file: kept } = await uploadInChunks<{ file: DccFile }>(file, {
          purpose: 'dcc-send',
          filename: file.name,
          onProgress: (percent) => {
            if (this.uploading) this.uploading.percent = percent;
          },
        });
        this.applyFile(kept);
        return kept;
      } catch (e: any) {
        this.uploadError = e?.message || 'upload failed';
        throw e;
      } finally {
        this.uploading = null;
      }
    },

    async sendPicked(fileId: number): Promise<DccTransfer | null> {
      const pick = this.pick;
      if (!pick) return null;
      const transfer = await this.sendFile(
        pick.networkId,
        pick.nick,
        fileId,
        pick.passive,
        pick.secure === true,
      );
      this.pick = null;
      return transfer;
    },

    // The server makes it passive when it cannot listen (#1154). `secure` is an
    // SSEND (#1157).
    openSendTo(networkId: number, nick: string, secure = false): void {
      this.openToSend({ networkId, nick, passive: false, secure });
    },

    // `/dcc send <nick>` with no file: open Files to pick one, or upload one.
    openToSend(pick: DccSendPick): void {
      this.open();
      this.pick = pick;
    },

    // Resolves once the offer is sent; the outcome arrives as notices in the
    // `=nick` buffer.
    async openChat(
      networkId: number,
      nick: string,
      passive = false,
      secure = false,
    ): Promise<void> {
      await api('/api/dcc/chat', { method: 'POST', body: { networkId, nick, passive, secure } });
    },

    async closeChat(networkId: number, nick: string): Promise<void> {
      await api('/api/dcc/chat/close', { method: 'POST', body: { networkId, nick } });
    },

    open(): void {
      this.panelOpen = true;
      this.pick = null;
      if (!useConfigStore().features.dcc) return;
      void this.loadAccount();
      this.load().catch(() => {
        /* surfaced via listError */
      });
      this.loadFiles().catch(() => {
        /* surfaced via filesError */
      });
    },
    close(): void {
      this.panelOpen = false;
      this.pick = null;
    },

    // Runs with every snapshot: catches up on frames missed while the socket was
    // down.
    async resync(): Promise<void> {
      const config = useConfigStore();
      await config.fetch();
      if (!config.features.dcc) return;
      void this.loadAccount();
      this.load().catch(() => {});
      this.loadFiles().catch(() => {});
    },
  },
});
