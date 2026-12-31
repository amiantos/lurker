// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-user data export and import. An export builds in a worker thread on its
// own readonly db connection: building inline on the request crashed the
// process on large exports (lurker#175).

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

router.get('/preview', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const settingsOnly = await computeExportPreview(db, req.user!.id, { includeMessages: false });
    const withMessages = await computeExportPreview(db, req.user!.id, { includeMessages: true });
    res.json({
      settingsOnly,
      withMessages,
      username: req.user!.username,
      // Distinct from the upload cap: an archive gets its own, larger limit (#649).
      maxImportBytes: clampToTransport(MAX_IMPORT_BYTES),
      // A chunked import session is under no proxy limit (#650).
      maxChunkedImportBytes: MAX_IMPORT_BYTES,
      uploadChunkBytes: uploadChunkBytes(),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/latest', (req: Request, res: Response, next: NextFunction) => {
  try {
    const job = getLatestJobForUser(req.user!.id);
    res.json({ job: job ? toClientJob(job) : null });
  } catch (err) {
    next(err);
  }
});

// One build of each kind per user at a time: a second request returns the
// in-flight job.
// Paused accounts may export too.
router.post('/', (req: Request, res: Response, next: NextFunction) => {
  try {
    const includeMessages = parseBool(req.body?.include_messages ?? req.query.include_messages);
    const { job, alreadyRunning } = startExport(req.user!.id, includeMessages);
    res.status(alreadyRunning ? 200 : 202).json({ job: toClientJob(job), alreadyRunning });
  } catch (err) {
    next(err);
  }
});

// Null for an unknown scope. Ids are only shaped here; startLogExport checks
// ownership.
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

router.get('/logs/latest', (req: Request, res: Response, next: NextFunction) => {
  try {
    const job = getLatestJobForUser(req.user!.id, 'logs');
    res.json({ job: job ? toClientJob(job) : null });
  } catch (err) {
    next(err);
  }
});

// With alreadyRunning, the job returned is the in-flight one, whatever its scope.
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
    // The artifact was swept on expiry, or the row is stale.
    res.status(410).json({ error: 'export artifact is no longer available' });
    return;
  }
  // res.download serves the unknown .lurk extension as octet-stream, so Safari
  // does not auto-unarchive it, and honors Range so a download resumes.
  const fallback = job.kind === 'logs' ? 'lurker-logs.zip' : 'lurker-export.lurk';
  res.download(filePath, job.filename || fallback, (err) => {
    if (err) {
      // Client aborted or the file vanished mid-send; headers may be out.
      if (!res.headersSent) next(err);
      return;
    }
    markDownloaded(job.id);
  });
});

const importRouter = Router();
importRouter.use(requireAuth);

const IMPORT_TMP_DIR = path.join(os.tmpdir(), 'lurker-imports');
// Owner-only: an uploaded .lurk holds decrypted network passwords.
fs.mkdirSync(IMPORT_TMP_DIR, { recursive: true, mode: 0o700 });

/**
 * Multer's DiskStorage recreates a missing dir with no mode, so a tmp reaper
 * could leave it world-readable. Recreates and chmods it before each import;
 * throws when the mode cannot be enforced.
 */
function ensureImportTmpDir(): void {
  fs.mkdirSync(IMPORT_TMP_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(IMPORT_TMP_DIR, 0o700);
  } catch (err) {
    // Windows has no POSIX modes, so there is nothing to verify.
    if (process.platform === 'win32') return;
    // chmod can fail where the mode is already fine (an exotic mount), so check
    // the mode before refusing.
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

// Built per request so the transport ceiling is read live. A proxy resets the
// connection on an oversize archive before Express sees it; clamping to the
// ceiling answers with a 413 instead (#649).
const importUpload = (req: Request, res: Response, next: NextFunction): void => {
  try {
    ensureImportTmpDir();
  } catch (err) {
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
    // busboy's default param charset is latin-1, which mangles non-ASCII filenames.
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
    if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
  }
});

/** Throws only what is not an ImportError. The caller removes the file. */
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
      // ImportError.code is set in its constructor and missing from its type.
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
