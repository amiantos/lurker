// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Server-to-client upload progress over the user's WS (#545): the browser's
// `xhr.upload` only measures browser-to-server, not processing or the provider send.
//
// The events are optional: the HTTP response completes the upload, and a client
// that sends no token gets none.

import { fanOutToUser } from '../ws/wsHub.js';

const THROTTLE_MS = 150;

export type UploadPhase = 'processing' | 'sending';

/**
 * Floored and clamped to 99 until `sent >= total`. Rounding would report 100
 * early, and the de-dupe on `lastPercent` would then drop the real 100.
 */
function percentSent(sentBytes: number, totalBytes: number): number {
  if (totalBytes <= 0 || sentBytes >= totalBytes) return 100;
  return Math.min(99, Math.max(0, Math.floor((sentBytes / totalBytes) * 100)));
}

export interface UploadProgress {
  /** The sharp re-encode or in-place media scrub. No percentage: it is one
   *  native call. */
  processing(): void;
  /** The send to the provider has begun. Emitted even for drivers that never
   *  report bytes (`local` renames the temp file). */
  sending(): void;
  /** Handed to the driver as UploadMeta.onProgress. Throttled. */
  onBytes(sentBytes: number, totalBytes: number): void;
}

const NOOP: UploadProgress = {
  processing() {},
  sending() {},
  onBytes() {},
};

/**
 * `token` is the client's own random string, echoed back: events fan out to all
 * of a user's sockets, so it ties them to one upload. Null means no events.
 *
 * `destination` is the resolved uploader's label.
 */
export function makeUploadProgress(
  userId: number,
  token: string | null,
  destination: string,
): UploadProgress {
  if (!token) return NOOP;

  const emit = (phase: UploadPhase, percent: number | null): void => {
    fanOutToUser(userId, { kind: 'upload-progress', token, phase, destination, percent });
  };

  let lastEmitAt = 0;
  let lastPercent = -1;

  return {
    processing() {
      emit('processing', null);
    },
    sending() {
      // Null, not 0: `local` never calls onBytes, so a 0% would stay for the
      // whole send.
      emit('sending', null);
      // Starts the throttle clock but leaves lastPercent, so a true 0% still goes out.
      lastEmitAt = Date.now();
    },
    onBytes(sentBytes, totalBytes) {
      const percent = percentSent(sentBytes, totalBytes);
      // 100 bypasses the throttle: it is the frame that ends the sending phase.
      if (percent === lastPercent) return;
      const now = Date.now();
      if (percent < 100 && now - lastEmitAt < THROTTLE_MS) return;
      lastEmitAt = now;
      lastPercent = percent;
      emit('sending', percent);
    },
  };
}
