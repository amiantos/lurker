// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Deletes a hosted upload through the control plane (control-plane #55): a cell
// holds only its upload key, so a compromised cell cannot wipe the bucket. The
// bytes go first; the history row is dropped only on success, so a failure can retry.

import {
  controlPlaneConfigured,
  requestOwnerDelete,
  reportRow,
  type OwnerDeleteAnswer,
} from '../moderationReport.js';
import {
  deleteUploadUnlessRemoved,
  getUnsyncedUploadForReport,
  getUploadForReport,
} from '../../db/uploadHistory.js';
import { getHostedUploaderId } from '../../db/uploaderConfig.js';
import { NODE_UPLOAD_PROVIDER_ID } from '../uploadProviders/nodeUpload.js';
import * as systemLog from '../systemLog.js';

// 'hoarder' is the dropper's id on rows from before the #537 rename.
const HOSTED_PROVIDERS: ReadonlySet<string> = new Set([NODE_UPLOAD_PROVIDER_ID, 'hoarder']);

/**
 * False for the cell's admin, who has no control-plane account to own an upload.
 * A row with no config predates #510; one naming another config came from the
 * user's own uploader, which only its own driver can delete.
 */
export function hostedDeletable(
  row: { provider: string; uploader_config_id: number | null },
  isAdmin: boolean,
): boolean {
  if (isAdmin || !HOSTED_PROVIDERS.has(row.provider) || !controlPlaneConfigured()) return false;
  return row.uploader_config_id == null || row.uploader_config_id === getHostedUploaderId();
}

export type HostedDeleteResult =
  | { ok: true }
  | { ok: false; status: number; error: string; retryAfter?: number };

// A double tap or a second device joins the delete in flight.
const inFlight = new Map<string, Promise<HostedDeleteResult>>();

export function deleteHostedUpload(userId: number, id: number): Promise<HostedDeleteResult> {
  const key = `${userId}:${id}`;
  const running = inFlight.get(key);
  if (running) return running;
  const run = deleteOnce(userId, id).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function deleteOnce(userId: number, id: number): Promise<HostedDeleteResult> {
  // A row the control plane hasn't acknowledged may hold an object it hasn't
  // indexed (a poster thumbnail stored after the first report, #778), so its
  // report lands before the delete.
  const unsynced = getUnsyncedUploadForReport(userId, id);
  if (unsynced && !(await reportRow(unsynced))) {
    return {
      ok: false,
      status: 503,
      error: 'this upload is still being recorded — try again shortly',
    };
  }
  let answer = await requestOwnerDelete(id, userId);
  if (answer.code === 'not_indexed') {
    const row = getUploadForReport(userId, id);
    if (row && (await reportRow(row))) answer = await requestOwnerDelete(id, userId);
  }
  if (answer.status >= 200 && answer.status < 300) {
    // A takedown that landed meanwhile keeps its tombstone.
    if (!deleteUploadUnlessRemoved(userId, id) && getUploadForReport(userId, id)) {
      return { ok: false, status: 409, error: 'this upload was removed by moderation' };
    }
    return { ok: true };
  }
  return refusal(answer);
}

// The control plane's own wording is for operators.
function refusal(answer: OwnerDeleteAnswer): HostedDeleteResult & { ok: false } {
  // By status as well as code: a proxy's 429 or 409 has no JSON body.
  const code =
    answer.code ??
    (answer.status === 429 ? 'rate_limited' : answer.status === 409 ? 'taken_down' : undefined);
  switch (code) {
    case 'taken_down':
      return { ok: false, status: 409, error: 'this upload was removed by moderation' };
    case 'not_owner':
      // The control plane has no account for this cell user.
      systemLog.log({
        scope: 'node',
        text: `hosted upload delete refused: the control plane does not own this user's upload (${answer.error ?? 'not_owner'})`,
      });
      return { ok: false, status: 409, error: 'this upload cannot be deleted' };
    case 'rate_limited':
      return {
        ok: false,
        status: 429,
        error: 'too many deletes right now — try again shortly',
        retryAfter: answer.retryAfter,
      };
    case 'not_indexed':
      return {
        ok: false,
        status: 503,
        error: 'this upload is still being recorded — try again shortly',
      };
    case 'storage_unavailable':
      return { ok: false, status: 502, error: 'could not delete it right now — try again' };
    default:
      // Unreachable, unconfigured, or refused for a reason only the operator can fix.
      systemLog.log({
        scope: 'node',
        text:
          answer.status === 0
            ? `hosted upload delete: the control plane could not be reached (${answer.error ?? 'no answer'})`
            : `hosted upload delete refused by the control plane: ${answer.status} ${answer.code ?? ''} ${answer.error ?? ''}`.trim(),
      });
      return {
        ok: false,
        status: answer.status === 503 ? 503 : 502,
        error: 'the upload host could not delete it',
      };
  }
}
