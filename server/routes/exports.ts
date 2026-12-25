// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-user data export/import endpoints.
//
// Export is asynchronous: POST starts a background build (a worker thread on
// its own readonly db connection — see services/exports/exportJobs.ts), progress is
// pushed over the WebSocket, and the finished .lurk artifact is fetched from a
// separate authenticated, resumable download endpoint. Building the zip inline
// on the request (and on the shared db connection) is what crashed the process
// on large exports — lurker#175.
//
// Import restores an export zip into a fresh account. See
// server/db/exportSchema.js for the per-table contract that drives both
// directions.

import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import multer from 'multer';
import { requireAuth } from '../middleware/auth.js';
import db from '../db/index.js';
import { computeExportPreview } from '../services/exports/exportService.js';
import {
  startExport,
  startLogExport,
  toClientJob,
  exportArtifactPath,
} from '../services/exports/exportJobs.js';
import type { LogScope } from '../services/exports/logExport.js';
import { getLatestJobForUser, getExportJobForUser, markDownloaded } from '../db/dataExports.js';
import { importFromZipFile, ImportError } from '../services/importService.js';
import ircManager from '../services/irc/ircManager.js';
import { listNetworksForUser } from '../db/networks.js';
import {
  clampToTransport,
  formatCapMb,
  MAX_IMPORT_BYTES,
  uploadChunkBytes,
} from '../services/uploads/uploadLimits.js';

const router = Router();
router.use(requireAuth);

function parseBool(v: unknown): boolean {
  const s = String(v ?? '').toLowerCase();
  return v === true || s === '1' || s === 'true';
}

// GET /api/exports/preview — return row counts for both flavors so the
// client can show what's about to be downloaded.
router.get('/preview', (req: Request, res: Response, next: NextFunction) => {
  try {
    const settingsOnly = computeExportPreview(db, req.user!.id, { includeMessages: false });
    const withMessages = computeExportPreview(db, req.user!.id, { includeMessages: true });
    res.json({
      settingsOnly,
      withMessages,
      username: req.user!.username,
      // #649: the import pane already fetches this on mount, so it rides along
      // rather than costing a second request. Distinct from the upload cap on the
      // snapshot — an archive gets its own, much larger, limit.
      maxImportBytes: clampToTransport(MAX_IMPORT_BYTES),
      // #650: an import session sends the archive in chunks, so no proxy
      // limit applies to it, and chunks of this size.
      maxChunkedImportBytes: MAX_IMPORT_BYTES,
      uploadChunkBytes: uploadChunkBytes(),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/exports/latest — the user's most recent export job (any status), so
// the client can restore "preparing…" / "ready to download" on page load.
router.get('/latest', (req: Request, res: Response, next: NextFunction) => {
  try {
    const job = getLatestJobForUser(req.user!.id);
    res.json({ job: job ? toClientJob(job) : null });
  } catch (err) {
    next(err);
  }
});

// POST /api/exports { include_messages } — start a background export. Refuses
// to start a second concurrent build for the same user (returns the in-flight
// job with alreadyRunning=true). Allowed for paused accounts too: exporting
// your own data is the one thing a suspended user must always be able to do.
router.post('/', (req: Request, res: Response, next: NextFunction) => {
  try {
    const includeMessages = parseBool(req.body?.include_messages ?? req.query.include_messages);
    const { job, alreadyRunning } = startExport(req.user!.id, includeMessages);
    res.status(alreadyRunning ? 200 : 202).json({ job: toClientJob(job), alreadyRunning });
  } catch (err) {
    next(err);
  }
});

// ---- chat logs as plain text (#1335) ----
//
// The same job lifecycle as the .lurk above, a kind of its own: a user can hold
// one of each, progress comes on `log-export` frames, and the finished zip is
// fetched from the same download route below.

// The scope a request names, or null when it names none we know. Ids are only
// shaped here; whether they are the caller's is startLogExport's to say.
function parseLogScope(body: unknown): LogScope | null {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.scope === 'all') return { kind: 'all' };
  if (b.scope === 'network' && Number.isInteger(b.networkId)) {
    return { kind: 'network', networkId: b.networkId as number };
  }
  if (b.scope === 'buffer' && Number.isInteger(b.bufferId)) {
    return { kind: 'buffer', bufferId: b.bufferId as number };
  }
  return null;
}

// GET /api/exports/logs/latest — the user's most recent logs export, any status.
router.get('/logs/latest', (req: Request, res: Response, next: NextFunction) => {
  try {
    const job = getLatestJobForUser(req.user!.id, 'logs');
    res.json({ job: job ? toClientJob(job) : null });
  } catch (err) {
    next(err);
  }
});

// POST /api/exports/logs { scope: 'buffer' | 'network' | 'all', bufferId?,
// networkId? } — start a logs export. `202 {job}`, or `200` with
// alreadyRunning when one is in flight (the in-flight job, whatever its scope).
// `404` when the buffer or network isn't the caller's, `409 nothing_to_export`
// when the scope holds no line to write.
router.post('/logs', (req: Request, res: Response, next: NextFunction) => {
  try {
    const scope = parseLogScope(req.body);
    if (!scope) {
      res.status(400).json({ error: 'bad scope', code: 'bad_scope' });
      return;
    }
    const started = startLogExport(req.user!.id, scope);
    if ('error' in started) {
      if (started.error === 'not_found') {
        res.status(404).json({ error: 'nothing by that id', code: 'not_found' });
      } else {
        res.status(409).json({ error: 'nothing to export', code: 'nothing_to_export' });
      }
      return;
    }
    const { job, alreadyRunning } = started;
    res.status(alreadyRunning ? 200 : 202).json({ job: toClientJob(job), alreadyRunning });
  } catch (err) {
    next(err);
  }
});

// GET /api/exports/:id/download — stream a finished artifact. Authenticated +
// ownership-checked; supports HTTP Range (via res.download → sendFile) so an
// interrupted download resumes instead of restarting.
router.get('/:id/download', (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'bad export id' });
    return;
  }
  const job = getExportJobForUser(id, req.user!.id);
  if (!job) {
    res.status(404).json({ error: 'export not found' });
    return;
  }
  if (job.status !== 'done') {
    res.status(409).json({ error: 'export is not ready', status: job.status });
    return;
  }
  const filePath = job.file_path || exportArtifactPath(job.token);
  if (!fs.existsSync(filePath)) {
    // Row says done but the artifact is gone (expired sweep, or a stale row).
    res.status(410).json({ error: 'export artifact is no longer available' });
    return;
  }
  // res.download sets Content-Disposition: attachment and an octet-stream
  // Content-Type for the unknown .lurk extension (so Safari won't try to
  // auto-unarchive it), and honors Range requests.
  const fallback = job.kind === 'logs' ? 'lurker-logs.zip' : 'lurker-export.lurk';
  res.download(filePath, job.filename || fallback, (err) => {
    if (err) {
      // Client aborted or the file vanished mid-send; headers are likely out.
      if (!res.headersSent) next(err);
      return;
    }
    markDownloaded(job.id);
  });
});

const importRouter = Router();
importRouter.use(requireAuth);

const IMPORT_TMP_DIR = path.join(os.tmpdir(), 'lurker-imports');
// Owner-only — an uploaded .lurk holds the source account's decrypted network
// passwords, so other local users on a shared host mustn't be able to read the
// staged upload. Matches the 0700/0600 posture on the export side.
fs.mkdirSync(IMPORT_TMP_DIR, { recursive: true, mode: 0o700 });

/**
 * Re-assert the staging dir and its mode before each import.
 *
 * Multer's DiskStorage constructor runs `fs.mkdirSync(dest, {recursive:true})`
 * with NO mode (multer/storage/disk.js). While multer was built once at module
 * load that was a harmless no-op — the 0700 mkdir above had just run. Building
 * it per request means a tmp reaper (systemd-tmpfiles, macOS's /var/folders
 * cleaner) that removes the dir while the process is up would have multer
 * recreate it at 0777 & ~umask, i.e. world-readable, holding archives full of
 * decrypted network passwords. Recreate it ourselves first, and chmod so a dir
 * that already exists with the wrong mode self-heals rather than staying wrong
 * for the life of the process.
 *
 * THROWS rather than proceeding if the mode can't be enforced. A chmod that
 * fails on POSIX means the directory isn't ours to secure (EPERM — someone else
 * owns it), and staging an archive of decrypted network passwords somewhere
 * other local users can read it is worse than refusing the import. Refusing is
 * loud, recoverable, and tells the operator something real; proceeding is a
 * silent credential leak.
 */
function ensureImportTmpDir(): void {
  fs.mkdirSync(IMPORT_TMP_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(IMPORT_TMP_DIR, 0o700);
  } catch (err) {
    // Windows has no POSIX modes — chmod there is a no-op at best and its
    // st_mode is meaningless, so there is nothing to verify and nothing to
    // refuse over.
    if (process.platform === 'win32') return;
    // chmod can also fail somewhere the mode is already fine (an exotic mount).
    // Verify before refusing, so we fail on the actual exposure rather than on
    // the syscall.
    const mode = fs.statSync(IMPORT_TMP_DIR).mode & 0o777;
    if ((mode & 0o077) === 0) return;
    throw new Error(
      `import staging dir ${IMPORT_TMP_DIR} is mode ${mode.toString(8)} and could not be ` +
        `secured to 0700 (${err instanceof Error ? err.message : String(err)}); refusing to ` +
        'stage an archive containing decrypted network credentials where other local users ' +
        'can read it',
    );
  }
}

// Resolved per request, not once at module load, so the operator's declared
// transport ceiling is read live (and so tests can drive it). #649: an archive
// bigger than what the proxy in front of us will pass is rejected AT THE EDGE
// with a connection reset — Express never sees the request, and the 500 MB limit
// below is never consulted. Borrowing the ceiling turns that into a real 413
// naming a size. Unlike an upload an archive can't be compressed to fit, so this
// only makes the failure honest; #650 (chunked upload) is what makes a large
// import possible on a CDN-fronted instance.
const importUpload = (req: Request, res: Response, next: NextFunction): void => {
  try {
    ensureImportTmpDir();
  } catch (err) {
    // Operator-actionable, so say what's wrong rather than emitting a bare 500.
    console.error('[lurker] import staging dir is not secure:', err);
    res.status(500).json({
      error: 'the server could not prepare a private staging directory for the import',
      code: 'staging_dir_insecure',
    });
    return;
  }
  const limit = clampToTransport(MAX_IMPORT_BYTES);
  const handler = multer({
    dest: IMPORT_TMP_DIR,
    // See routes/uploads.ts: busboy's default param charset is latin-1, which mangles
    // any non-ASCII filename.
    defParamCharset: 'utf8',
    limits: { fileSize: limit, files: 1 },
  }).single('archive');
  handler(req, res, (err: unknown) => {
    if ((err as { code?: string })?.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: `archive exceeds ${formatCapMb(limit)} MB`,
        code: 'archive_too_large',
      });
      return;
    }
    next(err as Error | undefined);
  });
};

// POST /api/imports — upload an export zip and restore it into the
// caller's account. Refuses if the account already has data.
importRouter.post('/', importUpload, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'no archive uploaded' });
      return;
    }
    const { status, body } = await answerImport(req.user!.id, req.file.path);
    res.status(status).json(body);
  } catch (err) {
    next(err);
  } finally {
    // Drop the multer temp upload whether the import succeeded or failed.
    if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
  }
});

/** Restore the archive at `filePath` into the user's account; the answer as
 *  an HTTP status and body. Shared by the multipart route and an import
 *  session (#650), which keeps it. Throws only what isn't an ImportError. The
 *  caller removes the file. */
export async function answerImport(
  userId: number,
  filePath: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const result = await importFromZipFile(userId, filePath);
    // The account was empty, so every network it has now came from the archive.
    for (const network of listNetworksForUser(userId)) {
      ircManager.networkChanged(userId, network.id);
    }
    return { status: 200, body: { ok: true, ...result } };
  } catch (err) {
    if (err instanceof ImportError) {
      // ImportError.code is assigned in the JS constructor — not in the TS type yet
      const e = err as ImportError & { code: string };
      const status =
        e.code === 'account_not_empty'
          ? 409
          : e.code === 'format_too_new'
            ? 400
            : e.code === 'not_a_zip'
              ? 400
              : e.code === 'missing_manifest'
                ? 400
                : e.code === 'missing_data'
                  ? 400
                  : e.code === 'bad_manifest'
                    ? 400
                    : e.code === 'bad_data'
                      ? 400
                      : e.code === 'bad_messages'
                        ? 400
                        : e.code === 'bad_bookmarks'
                          ? 400
                          : e.code === 'entry_too_large'
                            ? 413
                            : e.code === 'too_many_entries'
                              ? 400
                              : 500;
      return { status, body: { error: e.message, code: e.code } };
    }
    throw err;
  }
}

export { router as exportsRouter, importRouter };
