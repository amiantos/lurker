// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-user data export: streams a zip of the tables EXPORT_TABLES marks exported.
// Every function takes its connection as an argument and the db singleton is
// not imported, so a worker thread can import this with its own connection.

import type { Writable } from 'stream';
import { Readable } from 'stream';
import type { Database } from 'better-sqlite3';
import { ZipArchive } from 'archiver';
import { EXPORT_TABLES, EXPORT_FORMAT_VERSION, historyFileTables } from '../../db/exportSchema.js';
import { listAvatarTiles } from '../../db/avatarSets.js';
import { thumbnailFormat } from '../media/thumbnailFormat.js';
import { decryptSecret } from '../../utils/secretCrypto.js';
import { timeSyncWork } from '../syncWork.js';

interface ExportTableDefWithScope {
  scope: string;
  columns: string[];
  mode: string;
  section?: string;
  pk?: string;
  blobColumns?: string[];
  encryptedColumns?: string[];
  rekeyOnImport?: boolean;
  fkRekey?: Record<string, string>;
  rowWhere?: string;
  // Row order in the archive when there is no pk to order by.
  orderBy?: string;
}

export type ExportProgressFn = (processed: number, total: number) => void;

function scopeFilter(scope: string, userId: number): { where: string; params: number[] } {
  switch (scope) {
    case 'identity':
      return { where: 'WHERE id = ?', params: [userId] };
    case 'user_id':
      return { where: 'WHERE user_id = ?', params: [userId] };
    case 'via_network':
      return {
        where: 'WHERE network_id IN (SELECT id FROM networks WHERE user_id = ?)',
        params: [userId],
      };
    case 'via_rules':
      return {
        where: 'WHERE rule_id IN (SELECT id FROM highlight_rules WHERE user_id = ?)',
        params: [userId],
      };
    // scope = 'user' keeps the instance's own uploader rows, the operator's
    // configuration, out of a user's export (#514).
    case 'owned_uploaders':
      return { where: "WHERE scope = 'user' AND owner_user_id = ?", params: [userId] };
    default:
      throw new Error(`exportService: unknown scope "${scope}"`);
  }
}

function countRows(
  db: Database,
  table: string,
  scope: string,
  userId: number,
  rowWhere?: string,
): number {
  const { where, params } = scopeFilter(scope, userId);
  const extra = rowWhere ? ` AND (${rowWhere})` : '';
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}${extra}`).get(...params) as {
      n: number;
    }
  ).n;
}

// BLOB columns are written as separate zip entries; hasThumbnail tells the
// importer to look for the file.
function projectRow(
  row: Record<string, unknown>,
  def: ExportTableDefWithScope,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of def.columns) {
    if (def.blobColumns?.includes(col)) continue;
    out[col] = row[col];
  }
  if (def.blobColumns?.includes('thumbnail')) {
    out.hasThumbnail = row.thumbnail != null;
  }
  return out;
}

// Rows per page, and per synchronous chunk between event-loop yields.
// Overridable per call so a test can span many pages on few rows (#820).
const MESSAGE_PAGE = 2000;

// Each page is a complete `.all()` that releases its statement before the
// await. An `.iterate()` cursor held open across a yield makes a concurrent
// write on the shared connection throw "database connection is busy" (#175).
async function* messagesNdjsonGenerator(
  db: Database,
  userId: number,
  total: number,
  onProgress?: ExportProgressFn,
  pageSize: number = MESSAGE_PAGE,
): AsyncGenerator<string> {
  const def = EXPORT_TABLES.messages as ExportTableDefWithScope;
  const { where, params } = scopeFilter(def.scope, userId);
  const cols = def.columns.join(', ');
  // Interpolated into the SQL, so coerced first. Infinity and values from 1e21
  // up (exponent form) would be syntax errors at prepare().
  const requested = Math.floor(pageSize);
  const limit =
    Number.isFinite(requested) && requested >= 1 ? Math.min(requested, 1_000_000) : MESSAGE_PAGE;
  const pageStmt = db.prepare(
    `SELECT ${cols} FROM messages ${where} AND id > ? ORDER BY id ASC LIMIT ${limit}`,
  );
  let lastId = 0;
  let processed = 0;
  for (;;) {
    const rows = timeSyncWork('export page', () => pageStmt.all(...params, lastId)) as Array<
      Record<string, unknown> & { id: number }
    >;
    if (rows.length === 0) break;
    for (const row of rows) {
      lastId = row.id;
      processed += 1;
      yield JSON.stringify(projectRow(row, def)) + '\n';
    }
    // `total` was counted before the walk; a write mid-export can push the
    // row count past it.
    if (onProgress) onProgress(processed, Math.max(total, processed));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (onProgress) onProgress(processed, Math.max(total, processed));
}

function selectAll(
  db: Database,
  table: string,
  def: ExportTableDefWithScope,
  userId: number,
): Record<string, unknown>[] {
  const { where, params } = scopeFilter(def.scope, userId);
  const rowWhere = def.rowWhere ? ` AND (${def.rowWhere})` : '';
  const cols = def.columns.join(', ');
  const orderCol = def.orderBy ?? def.pk;
  const order = orderCol ? `ORDER BY ${orderCol} ASC` : '';
  return db
    .prepare(`SELECT ${cols} FROM ${table} ${where}${rowWhere} ${order}`)
    .all(...params) as Record<string, unknown>[];
}

export async function computeExportPreview(
  db: Database,
  userId: number,
  { includeMessages = false } = {},
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [table, def] of Object.entries(EXPORT_TABLES)) {
    const d = def as ExportTableDefWithScope;
    if (d.mode !== 'export' && d.mode !== 'partial') continue;
    // Every section but data.json travels only with message history.
    if (d.section && d.section !== 'data' && !includeMessages) {
      counts[table] = 0;
      continue;
    }
    counts[table] =
      table === 'messages'
        ? await countExportMessages(db, userId)
        : countRows(db, table, d.scope, userId, d.rowWhere);
  }
  return counts;
}

export interface ExportPreview {
  settingsOnly: Record<string, number>;
  withMessages: Record<string, number>;
}

// One count per user at a time: every caller that arrives while it runs gets
// its result, so repeated requests cannot stack walks of the same history.
const previewsInFlight = new Map<number, Promise<ExportPreview>>();

export function exportPreviewFor(db: Database, userId: number): Promise<ExportPreview> {
  const running = previewsInFlight.get(userId);
  if (running) return running;
  const preview = (async () => ({
    settingsOnly: await computeExportPreview(db, userId, { includeMessages: false }),
    withMessages: await computeExportPreview(db, userId, { includeMessages: true }),
  }))().finally(() => previewsInFlight.delete(userId));
  previewsInFlight.set(userId, preview);
  return preview;
}

// Rows per page of the message count, and per synchronous chunk between yields.
const COUNT_PAGE = 50_000;

/**
 * Every message the export would write. Keyset pages with a yield between
 * them, as the admin Storage pane counts (db/storageStats.ts): one COUNT(*)
 * over a large account's history holds the event loop for seconds.
 */
export async function countExportMessages(
  db: Database,
  userId: number,
  pageRows = COUNT_PAGE,
): Promise<number> {
  const networks = db.prepare('SELECT id FROM networks WHERE user_id = ?').all(userId) as Array<{
    id: number;
  }>;
  // Counted in SQL: a page of ids read into JavaScript costs several times the
  // count itself.
  const page = db.prepare(
    `SELECT COUNT(*) AS n, MAX(id) AS last FROM (
       SELECT id FROM messages WHERE network_id = ? AND id > ? ORDER BY id ASC LIMIT ?
     )`,
  );
  let total = 0;
  for (const { id: networkId } of networks) {
    let afterId = 0;
    for (;;) {
      const { n, last } = page.get(networkId, afterId, pageRows) as {
        n: number;
        last: number | null;
      };
      total += n;
      if (n < pageRows || last === null) break;
      afterId = last;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return total;
}

function getSchemaVersion(db: Database): number {
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`).get() as
    | { value: string }
    | undefined;
  return row ? parseInt(row.value, 10) || 0 : 0;
}

// Resolves once the archive is finalized and `destStream` has finished or closed.
export async function buildExportZip(
  db: Database,
  userId: number,
  { includeMessages = false, messagePageSize = MESSAGE_PAGE } = {},
  destStream: Writable,
  onProgress?: ExportProgressFn,
): Promise<void> {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const archiveDone = new Promise<void>((resolve, reject) => {
    archive.on('error', reject);
    archive.on('warning', (err) => {
      // archiver's ENOENT warnings are non-fatal.
      if (err.code !== 'ENOENT') reject(err);
    });
    destStream.on('error', reject);
    destStream.on('finish', resolve);
    destStream.on('close', resolve);
  });

  archive.pipe(destStream);

  const sections: string[] = ['data'];
  const counts: Record<string, number> = {};

  const data: Record<string, unknown[]> = {};
  for (const [table, def] of Object.entries(EXPORT_TABLES)) {
    const d = def as ExportTableDefWithScope;
    if (d.mode !== 'export' && d.mode !== 'partial') continue;
    if (d.section && d.section !== 'data') continue;
    const rows = selectAll(db, table, d, userId);
    // Secrets encrypted at rest on hosted cells are exported as plaintext, so
    // the archive restores on a self-host that lacks the key.
    if (d.encryptedColumns) {
      for (const row of rows) {
        for (const col of d.encryptedColumns) {
          row[col] = decryptSecret(row[col] as string | null);
        }
      }
    }
    data[table] = rows.map((row) => projectRow(row, d));
    counts[table] = rows.length;

    // The extension is sniffed from the bytes: one account can hold both WebP
    // and older JPEG thumbnails (#560).
    if (d.blobColumns?.includes('thumbnail')) {
      for (const row of rows) {
        if (row.thumbnail != null) {
          const blob = row.thumbnail as Buffer;
          const { ext } = thumbnailFormat(blob);
          archive.append(blob, { name: `thumbnails/${row.id as number}.${ext}` });
        }
      }
    }
  }

  // Avatar tiles are named by set and index so the importer can restore their
  // order (#607).
  for (const set of (data.avatar_sets ?? []) as Array<{ id: number }>) {
    for (const tile of listAvatarTiles(set.id)) {
      archive.append(tile.data, {
        name: `avatar_sets/${set.id}/${String(tile.idx).padStart(3, '0')}.webp`,
      });
    }
  }

  if (includeMessages) {
    sections.push('messages');
    // The manifest needs the count before the stream drains.
    // Raced with archiveDone: entries appended above may already be flowing to
    // the destination, a failed one rejects it at once, and an unawaited
    // rejection would take the process down. One that closed without an error
    // is as gone: finalizing into it would wait on backpressure for ever.
    let total: number;
    try {
      total = await Promise.race([
        countExportMessages(db, userId),
        archiveDone.then((): number => {
          throw new Error('export destination closed before the archive was written');
        }),
      ]);
    } catch (err) {
      archive.abort();
      throw err;
    }
    // Before the first page streams, so the job shows its size from the start.
    onProgress?.(0, total);
    counts.messages = total;
    const messagesStream = Readable.from(
      messagesNdjsonGenerator(db, userId, total, onProgress, messagePageSize),
      { encoding: 'utf8' },
    );
    archive.append(messagesStream, { name: 'messages.ndjson' });

    for (const [table, d] of historyFileTables()) {
      const def = d as ExportTableDefWithScope;
      sections.push(def.section!);
      const rows = selectAll(db, table, def, userId).map((row) => projectRow(row, def));
      archive.append(JSON.stringify(rows, null, 2), { name: `${def.section}.json` });
      counts[table] = rows.length;
    }
  } else {
    counts.messages = 0;
    for (const [table] of historyFileTables()) counts[table] = 0;
  }

  archive.append(JSON.stringify(data, null, 2), { name: 'data.json' });

  const manifest = {
    export_format_version: EXPORT_FORMAT_VERSION,
    db_schema_version: getSchemaVersion(db),
    exported_at: new Date().toISOString(),
    source_user_id: userId,
    sections,
    counts,
  };
  archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });

  // Together: a destination that fails mid-finalize rejects archiveDone, and a
  // rejection nothing is waiting on yet would take the process down.
  await Promise.all([archive.finalize(), archiveDone]);
}

// A `.lurk` file is a zip; the extension keeps Safari from auto-unarchiving
// the download.
export function buildExportFilename(username: string, { includeMessages = false } = {}): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const safe = String(username || 'user').replace(/[^a-zA-Z0-9_-]/g, '_');
  const suffix = includeMessages ? '' : '-settings';
  return `lurker-export-${safe}-${date}${suffix}.lurk`;
}
