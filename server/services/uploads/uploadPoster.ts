// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Poster thumbnails for uploaded video and audio (#778). The cell has no ffmpeg,
// so the lurker-previews decoder fetches the upload from its public URL.
//
// The thumbnail is stored like an image upload's (inline BLOB or a `thumbs/`
// object), never in the preview byte cache: it must live and die with the upload.

import { decoderResolve, type DecoderResolve } from '../previews/previewClient.js';
import { imageSignatureOf } from '../../utils/imageSignature.js';
import * as imagePipeline from '../media/imagePipeline.js';
import { fanOutToUser } from '../ws/wsHub.js';
import { reportRow } from '../moderationReport.js';
import {
  markPosterTried,
  setUploadThumbnail,
  uploadAwaitsThumbnail,
} from '../../db/uploadHistory.js';
import { effectiveSettings } from './uploadLimits.js';
import { loadDriverForRef } from '../uploadProviders/resolve.js';
import { previewsEnabled } from '../../utils/previews.js';
import { remoteThumbStore, type ThumbStore } from './uploadThumbStore.js';

/** The longest a busy decoder's Retry-After is honoured for the one retry. */
const MAX_BACKOFF_S = 30;

export interface UploadPosterJob {
  userId: number;
  uploadId: number;
  /** The upload's public URL, absolute. */
  url: string;
  /** The user's image format, so the thumbnail matches their other ones. */
  format: imagePipeline.OutputFormat;
  /** Null keeps the thumbnail as the row's inline BLOB. */
  storeRemotely: ThumbStore | null;
  /** Wait out a busy decoder and ask once more. */
  retryBusy: boolean;
  wait?: (ms: number) => Promise<void>;
}

/**
 * - `none`: the decoder has no poster for the file. Recorded on the row, which
 *   isn't asked about again for POSTER_RETRY_DAYS.
 * - `unavailable`: the decoder is down or busy. Not recorded.
 * - `skipped`: the row was deleted or taken down meanwhile. Not recorded.
 */
export type PosterOutcome = 'stored' | 'none' | 'unavailable' | 'skipped';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** A local upload on an instance with no public base has a root-relative URL,
 *  which the decoder cannot fetch. */
export function posterableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function posterableMime(mime: string | null): boolean {
  return !!mime && (mime.startsWith('video/') || mime.startsWith('audio/'));
}

// Uploads with an attempt waiting or running, so a list that shows the row
// doesn't ask again.
const pending = new Set<number>();

/** Never throws. */
export async function posterForUpload(job: UploadPosterJob): Promise<PosterOutcome> {
  const none = (): PosterOutcome => {
    markPosterTried(job.uploadId);
    return 'none';
  };
  try {
    let out: DecoderResolve = await decoderResolve(job.url, true);
    if (out.status === 'backoff' && job.retryBusy) {
      await (job.wait ?? sleep)(Math.min(out.retryAfterS, MAX_BACKOFF_S) * 1000);
      out = await decoderResolve(job.url, true);
    }
    if (out.status === 'backoff' || out.status === 'down') return 'unavailable';
    if (out.status !== 'ok' || !out.poster) return none();
    // The decoder is untrusted: its JPEG is checked here and re-encoded below.
    if (imageSignatureOf(out.poster.jpeg) !== 'image/jpeg') return none();
    let thumb: Buffer;
    try {
      thumb = await imagePipeline.thumbnail(out.poster.jpeg, { format: job.format });
    } catch {
      return none();
    }

    // Deleted or taken down while the decoder worked.
    if (!uploadAwaitsThumbnail(job.uploadId)) return 'skipped';

    let thumbnailUrl: string | null = null;
    if (job.storeRemotely) {
      try {
        thumbnailUrl = await job.storeRemotely(thumb);
      } catch {
        // falls back to the inline BLOB
      }
    }

    // A delete landing during the store call leaves a remote thumbnail no row
    // names. Its URL was never sent to anyone.
    if (!setUploadThumbnail(job.uploadId, thumbnailUrl ? null : thumb, thumbnailUrl)) {
      return 'skipped';
    }

    if (thumbnailUrl) {
      // The control plane has to index the object to ever delete it. The row is
      // marked unsynced, so the periodic flush retries a failure.
      void reportRow({ id: job.uploadId, user_id: job.userId }).catch(() => {});
    }
    // `uploadId`, not `id`: fan-out reads a numeric `id` as a message event id
    // and moves the socket's resume cursor to it.
    fanOutToUser(job.userId, {
      kind: 'upload-thumbnail',
      uploadId: job.uploadId,
      thumbnail_url: thumbnailUrl ?? `/api/uploads/${job.uploadId}/thumb`,
    });
    return 'stored';
  } catch {
    return 'skipped';
  }
}

/** Not awaited: the decoder takes seconds, and the upload's response must not
 *  wait for it. */
export function posterForUploadSoon(job: Omit<UploadPosterJob, 'retryBusy'>): void {
  pending.add(job.uploadId);
  void posterForUpload({ ...job, retryBusy: true }).finally(() => pending.delete(job.uploadId));
}

export interface PosterCandidate {
  id: number;
  url: string;
  mime: string;
  removed: number;
  has_thumbnail: number;
  thumbnail_url: string | null;
  poster_tried: number;
  uploader_config_id: number | null;
}

interface Queued {
  userId: number;
  row: PosterCandidate;
  /** The instance's public base, for a hosted thumbnail's root-relative URL. */
  baseUrl: string;
}

// Drained one at a time across the instance, leaving the decoder's pool to
// link previews.
const backlog: Queued[] = [];
let draining = false;

export function queuePosterCatchUp(
  userId: number,
  rows: PosterCandidate[],
  baseUrl: () => string,
): void {
  if (!previewsEnabled()) return;
  // Resolved once here: a queue entry must not hold the request for the
  // length of the drain.
  let base: string | null = null;
  for (const row of rows) {
    if (
      row.removed ||
      row.has_thumbnail ||
      row.thumbnail_url ||
      row.poster_tried ||
      pending.has(row.id) ||
      !posterableMime(row.mime) ||
      !posterableUrl(row.url)
    ) {
      continue;
    }
    pending.add(row.id);
    base ??= baseUrl();
    backlog.push({ userId, row, baseUrl: base });
  }
  if (!draining && backlog.length > 0) void drain();
}

async function drain(): Promise<void> {
  draining = true;
  try {
    for (let next = backlog.shift(); next; next = backlog.shift()) {
      // catchUp reads the DB outside posterForUpload's catch; an unhandled
      // rejection here would end the process.
      const outcome = await catchUp(next).catch((): PosterOutcome => 'skipped');
      pending.delete(next.row.id);
      if (outcome === 'unavailable') {
        // Drop the rest unmarked; the next list that shows them requeues them.
        for (const left of backlog.splice(0)) pending.delete(left.row.id);
      }
    }
  } finally {
    draining = false;
  }
}

async function catchUp({ userId, row, baseUrl }: Queued): Promise<PosterOutcome> {
  // A row whose uploader is gone keeps the thumbnail inline.
  const uploader = row.uploader_config_id != null ? loadDriverForRef(row.uploader_config_id) : null;
  const storeRemotely = uploader?.policy.hostsThumbnails
    ? remoteThumbStore(uploader.driver, uploader.driverConfig, () => baseUrl)
    : null;
  const settings = effectiveSettings(userId);
  return posterForUpload({
    userId,
    uploadId: row.id,
    url: row.url,
    format: settings['uploads.image.format'] === 'jpeg' ? 'jpeg' : 'webp',
    storeRemotely,
    retryBusy: false,
  });
}
