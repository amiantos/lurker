// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { requireAuth } from '../middleware/auth.js';
import {
  advertisedUploadLimits,
  effectiveUploadCapBytes,
  formatCapMb,
} from '../services/uploads/uploadLimits.js';
import { thumbnailFormat } from '../services/media/thumbnailFormat.js';
import { driverIds } from '../services/uploadProviders/index.js';
import { loadDriverForRef, deletableWith } from '../services/uploadProviders/resolve.js';
import { hostedDeletable, deleteHostedUpload } from '../services/uploads/hostedUploadDelete.js';
import type { UploadListRow } from '../db/uploadHistory.js';
import { queuePosterCatchUp } from '../services/uploads/uploadPoster.js';
import {
  listUploads,
  isUploadKind,
  getThumbnail,
  getUploadForReap,
  getUnsyncedUploadForReport,
  deleteUpload,
  setUploadFavorite,
} from '../db/uploadHistory.js';
import { controlPlaneConfigured, reportRow } from '../services/moderationReport.js';
import { configuredBaseUrl, publicBaseUrl } from '../utils/publicOrigin.js';
import { capText } from '../utils/capText.js';
import { hasFreeSpaceFor } from '../utils/diskSpace.js';
import { restrictionsOf } from '../db/users.js';
import { UPLOADS_RESTRICTED } from '../../shared/accountRestrictions.js';
import {
  processUpload,
  providerErrorStatus,
  UploadRequestError,
  UPLOAD_TMP_DIR,
  uploadTempName,
} from '../services/uploads/uploadService.js';

const router = Router();
router.use(requireAuth);

// Runs before multer so a restricted account's body is never spooled to disk.
function refuseIfUploadsRestricted(req: Request, res: Response, next: NextFunction): void {
  if (!restrictionsOf(req.user!).uploads) {
    res.status(403).json({ error: UPLOADS_RESTRICTED });
    return;
  }
  next();
}

let warnedRequestOriginFallback = false;

export function requestBaseUrl(req: Request): string {
  if (!configuredBaseUrl() && !warnedRequestOriginFallback) {
    warnedRequestOriginFallback = true;
    console.warn(
      '[lurker] PUBLIC_BASE_URL is not set; local-upload links are derived from ' +
        'the request Host/X-Forwarded-Host header, which a client can spoof. Set ' +
        'PUBLIC_BASE_URL to this instance’s public origin for stable links.',
    );
  }
  return publicBaseUrl(req);
}

const TMP_DIR = UPLOAD_TMP_DIR;

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, TMP_DIR),
  filename: (_req, _file, cb) => cb(null, uploadTempName()),
});

/** Tolerates ENOENT: the `local` driver renames the temp file into its storage dir. */
async function discardTemp(file?: Express.Multer.File): Promise<void> {
  if (!file?.path) return;
  await fs.promises.unlink(file.path).catch(() => {});
}

/**
 * Removes temp uploads a crash left behind. Age-gated past the request timeout
 * so it cannot race a live upload in another worker.
 */
export async function sweepTempUploads(maxAgeMs = 60 * 60 * 1000): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fs.promises.readdir(TMP_DIR);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of entries) {
    if (!name.startsWith('up-')) continue;
    const full = path.join(TMP_DIR, name);
    try {
      const stat = await fs.promises.stat(full);
      if (stat.mtimeMs < cutoff) {
        await fs.promises.unlink(full);
        removed++;
      }
    } catch {
      // already gone
    }
  }
  if (removed > 0) console.log(`[lurker] swept ${removed} orphaned upload temp file(s)`);
  return removed;
}

// Resolves the default uploader's cap before the body is read. The `uploaderId`
// override is in the unparsed multipart body, so the handler re-checks against
// the resolved uploader.
const uploadToDisk = (req: Request, res: Response, next: NextFunction): void => {
  const capBytes = effectiveUploadCapBytes(req.user!.id, req.user!.role === 'admin');
  // Free-disk floor (#650): the temp file shares a disk with the database.
  // Content-Length is the estimate; absent or over the cap, the cap is.
  const declared = Number(req.headers['content-length']);
  const expected =
    Number.isFinite(declared) && declared > 0 ? Math.min(declared, capBytes) : capBytes;
  if (!hasFreeSpaceFor(TMP_DIR, expected)) {
    res.status(507).json({ error: 'not enough free disk space on the server for this file' });
    return;
  }
  const handler = multer({
    storage,
    limits: { fileSize: capBytes, files: 1 },
    // busboy decodes multipart params as latin-1 by default, mangling non-ASCII
    // filenames; browsers send UTF-8.
    defParamCharset: 'utf8',
  }).single('image');
  handler(req, res, (err: unknown) => {
    // multer aborts the stream and unlinks its partial file at the cap.
    if ((err as { code?: string })?.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: `file exceeds ${formatCapMb(capBytes)} MB` });
      return;
    }
    next(err as Error | undefined);
  });
};

router.post(
  '/',
  refuseIfUploadsRestricted,
  uploadToDisk,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'no file uploaded' });
        return;
      }

      // An override outside the caller's allowed set is a 400, never a reroute to
      // the default.
      const requestedRaw = (req.body as { uploaderId?: unknown } | undefined)?.uploaderId;
      const requestedId = requestedRaw == null || requestedRaw === '' ? null : Number(requestedRaw);
      if (requestedId != null && !Number.isInteger(requestedId)) {
        res.status(400).json({ error: 'uploaderId must be an integer' });
        return;
      }

      // Client-chosen correlation token for the progress events (#545).
      const tokenRaw = (req.body as { progressToken?: unknown } | undefined)?.progressToken;

      // 'avatar' is a crop from the profile editor (#1189).
      const purpose = (req.body as { purpose?: unknown } | undefined)?.purpose ?? 'upload';
      if (purpose !== 'upload' && purpose !== 'avatar') {
        res.status(400).json({ error: "purpose must be 'upload' or 'avatar'" });
        return;
      }

      const uploaded = await processUpload({
        userId: req.user!.id,
        isAdmin: req.user!.role === 'admin',
        tempPath: req.file.path,
        size: req.file.size,
        claimedMime: req.file.mimetype,
        originalName: req.file.originalname,
        requestedUploaderId: requestedId,
        progressToken: typeof tokenRaw === 'string' && tokenRaw ? capText(tokenRaw, 64) : null,
        avatar: purpose === 'avatar',
        baseUrl: () => requestBaseUrl(req),
      });
      res.json(uploaded);
    } catch (err) {
      if (err instanceof UploadRequestError) {
        res.status(err.status).json({ error: err.message, ...err.extra });
        return;
      }
      next(err);
    } finally {
      // A client abort never reaches here (multer unlinks its partial file);
      // sweepTempUploads() covers a crash.
      await discardTemp(req.file);
    }
  },
);

// Same resolution as the DELETE gate, so the list never advertises a delete the
// route would refuse. Memoized per request.
function configDeletableCheck(): (configId: number | null) => boolean {
  const memo = new Map<number, boolean>();
  return (configId) => {
    if (configId == null) return false;
    let known = memo.get(configId);
    if (known === undefined) {
      const loaded = loadDriverForRef(configId);
      known = loaded != null && deletableWith(loaded.driver, loaded.driverConfig);
      memo.set(configId, known);
    }
    return known;
  };
}

router.get('/', (req: Request, res: Response) => {
  const before = req.query.before ? Number(req.query.before) : null;
  const limit = req.query.limit ? Number(req.query.limit) : 50;
  // Server-side (#547): the client only holds the pages it has scrolled through.
  const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const q = rawQ ? capText(rawQ, 200) : null;
  const kind = isUploadKind(req.query.kind) ? req.query.kind : null;
  // `before` is ignored for favorites: listUploads orders that view by starred
  // time, not id.
  const favorites = req.query.favorites === '1' || req.query.favorites === 'true';
  const rows: UploadListRow[] = listUploads(req.user!.id, { before, limit, q, kind, favorites });
  // Video and audio rows with no poster and no earlier attempt at one are queued;
  // each thumbnail arrives as an `upload-thumbnail` frame (#778).
  queuePosterCatchUp(req.user!.id, rows, () => requestBaseUrl(req));
  const configDeletable = configDeletableCheck();
  // Hosted rows are deleted through the control plane, not a driver handle.
  const isAdmin = req.user!.role === 'admin';
  res.json({
    items: rows.map((r) => {
      const {
        has_thumbnail,
        thumbnail_url,
        removed,
        uploader_config_id,
        has_ref,
        poster_tried: _posterTried,
        ...rest
      } = r;
      // favorited_at only orders the favourites view; it never leaves the server.
      const { favorited_at, ...item } = rest;
      const favorite = favorited_at != null;
      // A moderated-away upload is a tombstone with no bytes: no thumbnail.
      if (removed) return { ...item, favorite, removed: true };
      // A non-hosted row needs a delete ref captured at upload time and a
      // still-configured, delete-capable uploader.
      const can_delete =
        hostedDeletable({ provider: r.provider, uploader_config_id }, isAdmin) ||
        (Boolean(has_ref) && configDeletable(uploader_config_id));
      const thumb = thumbnail_url || (has_thumbnail ? `/api/uploads/${r.id}/thumb` : null);
      return { ...item, favorite, can_delete, ...(thumb ? { thumbnail_url: thumb } : {}) };
    }),
    providers: driverIds,
    // Same limits as the snapshot (#627, #872), for a REST-only client.
    ...advertisedUploadLimits(req.user!.id, req.user!.role === 'admin'),
  });
});

router.get('/:id/thumb', (req: Request, res: Response) => {
  const row = getThumbnail(req.user!.id, Number(req.params.id));
  // Remote-thumbnail uploads have no BLOB; the client uses thumbnail_url directly.
  if (!row || !row.thumbnail) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  // Sniffed: thumbnails stored before #560 are jpeg, so stored formats are mixed.
  res.setHeader('Content-Type', thumbnailFormat(row.thumbnail).mime);
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.send(row.thumbnail);
});

// Server-side so favorites follow the account across devices. A subpath, not a
// PATCH, because everything else about an upload is immutable.
router.put('/:id/favorite', (req: Request, res: Response) => {
  if (!setUploadFavorite(req.user!.id, Number(req.params.id), true)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ ok: true, favorite: true });
});

router.delete('/:id/favorite', (req: Request, res: Response) => {
  if (!setUploadFavorite(req.user!.id, Number(req.params.id), false)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ ok: true, favorite: false });
});

// Destroys the bytes, then drops the row; bytes first so a driver failure keeps
// the row for a retry (drivers treat "already gone" as success). Rows whose
// bytes cannot be destroyed are refused; those go through DELETE /:id/record.
router.delete('/:id', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  // The user-scoped lookup enforces ownership.
  const row = getUploadForReap(req.user!.id, id);
  if (!row) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  // Hosted: the control plane deletes the bytes, since the cell holds no delete
  // key (control-plane #55).
  if (!row.removed && hostedDeletable(row, req.user!.role === 'admin')) {
    const out = await deleteHostedUpload(req.user!.id, id);
    if (!out.ok) {
      if (out.retryAfter) res.set('Retry-After', String(out.retryAfter));
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.json({ ok: true });
    return;
  }
  const loaded =
    row.ref && !row.removed && row.uploader_config_id != null
      ? loadDriverForRef(row.uploader_config_id)
      : null;
  if (!loaded || !deletableWith(loaded.driver, loaded.driverConfig)) {
    res.status(409).json({ error: 'this upload cannot be deleted' });
    return;
  }
  try {
    await loaded.driver.delete!(row.ref!, loaded.driverConfig);
  } catch (err) {
    const e = err as { code?: string; message?: string };
    res
      .status(providerErrorStatus(e))
      .json({ error: e.message || 'delete failed', provider: row.provider });
    return;
  }
  deleteUpload(req.user!.id, id);
  res.json({ ok: true });
});

// Drops the record and leaves the file (#1289, #629). Not gated on can_delete:
// when that judgment is wrong (a swapped userhash, a host that lost the file)
// the delete fails forever and the row would be stuck.
router.delete('/:id/record', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const userId = req.user!.id;
  // Hosted: a row the control plane has not been told about holds the only copy
  // of its moderation report, and the file outlives the row, so the report lands
  // first.
  if (controlPlaneConfigured()) {
    const pending = getUnsyncedUploadForReport(userId, id);
    if (pending && !(await reportRow(pending))) {
      res.status(503).json({ error: 'this upload is still being recorded — try again shortly' });
      return;
    }
  }
  if (!deleteUpload(userId, id)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ ok: true });
});

export default router;
