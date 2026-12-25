// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A file sent in chunks through an upload session (#650), resuming from the
// server's offset after a failure. Complete can outlast a proxy's timeout
// (Cloudflare: 100 s), so a lost answer is read back from the session.

import { api, apiSend, type ApiError } from '../api.js';

export interface ChunkedUploadOptions {
  purpose: 'upload' | 'avatar' | 'import' | 'dcc-send';
  filename: string;
  /** Sent with complete, for the server's processing progress frames. */
  progressToken?: string;
  /** Bytes the server holds, plus the chunk in flight, as 0–100. */
  onProgress?: (percent: number) => void;
  /** Every byte is on the server; processing remains. */
  onSent?: () => void;
  /** `n` is 1-based. */
  retryDelayMs?: (n: number) => number;
  /** Poll interval while the server is processing. */
  pollMs?: number;
}

/** Consecutive failures; about a minute with the default delays. */
const MAX_RETRIES = 6;
const defaultDelay = (n: number) => Math.min(30_000, 1000 * 2 ** (n - 1));
/** A chunk with no bytes moving and no answer for this long is dead. */
const CHUNK_STALL_MS = 60_000;
/** Timeout for creating a session or reading its status. */
const ASK_MS = 30_000;
/** Wait on complete before asking the session instead. */
const COMPLETE_MS = 120_000;

interface SessionStatus {
  id: string;
  size: number;
  offset: number;
  chunkBytes: number;
  state?: 'open' | 'processing' | 'done';
  result?: { status: number; body: any };
}

// Retryable: no status at all (network error, stall, timeout), 408, 429, 5xx,
// and 409 (the server reporting its offset, or still busy).
function isFinal(err: unknown): boolean {
  const status = (err as ApiError).status;
  if (typeof status !== 'number') return false;
  return status !== 409 && status !== 408 && status !== 429 && status < 500;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ask = (url: string) => api<SessionStatus>(url, { signal: AbortSignal.timeout(ASK_MS) });

/** What complete answered, as `api()` would have: the body, or its error. */
function fromResult<T>(result: { status: number; body: any }): T {
  if (result.status >= 200 && result.status < 300) return result.body as T;
  const err = new Error(result.body?.error || 'upload failed') as ApiError;
  err.status = result.status;
  err.data = result.body;
  throw err;
}

/** Resolves with what the equivalent single request would have. */
export async function uploadInChunks<T = any>(file: Blob, opts: ChunkedUploadOptions): Promise<T> {
  const delay = opts.retryDelayMs ?? defaultDelay;
  const session = await api<SessionStatus>('/api/upload-sessions', {
    method: 'POST',
    body: {
      purpose: opts.purpose,
      size: file.size,
      filename: opts.filename,
      ...(file.type ? { mime: file.type } : {}),
    },
    signal: AbortSignal.timeout(ASK_MS),
  });
  const url = `/api/upload-sessions/${session.id}`;
  try {
    await sendChunks(file, url, session, opts, delay);
  } catch (err) {
    void api(url, { method: 'DELETE' }).catch(() => {});
    throw err;
  }
  opts.onSent?.();
  // The session is not deleted from here on: a complete whose answer was lost
  // may have done its work, and the session holds that answer.
  return finish<T>(url, opts, delay);
}

async function sendChunks(
  file: Blob,
  url: string,
  session: SessionStatus,
  opts: ChunkedUploadOptions,
  delay: (n: number) => number,
): Promise<void> {
  const report = (bytes: number) =>
    opts.onProgress?.(Math.min(100, Math.floor((bytes / file.size) * 100)));
  let offset = session.offset;
  let failures = 0;
  while (offset < file.size) {
    const chunk = file.slice(offset, offset + session.chunkBytes);
    try {
      const res = await apiSend<{ offset: number }>('PUT', url, chunk, {
        headers: {
          'Upload-Offset': String(offset),
          'Content-Type': 'application/octet-stream',
        },
        onProgress: (loaded) => report(offset + loaded),
        stallMs: CHUNK_STALL_MS,
      });
      offset = res.offset;
      failures = 0;
    } catch (err) {
      if (isFinal(err) || ++failures > MAX_RETRIES) throw err;
      await sleep(delay(failures));
      try {
        offset = (await ask(url)).offset;
      } catch (lookup) {
        if (isFinal(lookup)) throw lookup;
        // Still unreachable: retry at the known offset; a 409 corrects it.
      }
    }
    report(offset);
  }
}

async function finish<T>(
  url: string,
  opts: ChunkedUploadOptions,
  delay: (n: number) => number,
): Promise<T> {
  const pollMs = opts.pollMs ?? 2000;
  let failures = 0;
  let lastError: unknown = null;
  let sendComplete = true;
  for (;;) {
    if (sendComplete) {
      try {
        return await api<T>(`${url}/complete`, {
          method: 'POST',
          body: opts.progressToken ? { progressToken: opts.progressToken } : {},
          signal: AbortSignal.timeout(COMPLETE_MS),
        });
      } catch (err) {
        if (isFinal(err)) throw err;
        // The session says whether the work was done, even on the last try.
        lastError = err;
        failures++;
      }
    }
    await sleep(failures ? delay(failures) : pollMs);
    let s: SessionStatus;
    try {
      s = await ask(url);
    } catch (err) {
      if (isFinal(err) || ++failures > MAX_RETRIES) throw err;
      sendComplete = false;
      continue;
    }
    if (s.state === 'done' && s.result) return fromResult<T>(s.result);
    if (s.state === 'processing') {
      // Processing has no time limit.
      failures = 0;
      sendComplete = false;
      continue;
    }
    if (s.offset < s.size) throw new Error('the server lost part of the file');
    // Open and whole: complete never arrived.
    if (failures > MAX_RETRIES) throw lastError;
    sendComplete = true;
  }
}
