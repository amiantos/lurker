// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-user data import: replays a zip from exportService into the database
// under the importing user's id. Fresh accounts only.
//
// Messages are inserted in batched transactions with a yield between batches,
// so a large restore does not freeze the event loop (#180). A better-sqlite3
// transaction is synchronous and cannot span a yield, so there is no single
// transaction: a failure wipes the account back to empty (resetImportedData).

import yauzl from 'yauzl';
import type { ZipFile, Entry } from 'yauzl';
import { StringDecoder } from 'node:string_decoder';
import { Transform } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Statement, RunResult } from 'better-sqlite3';
import db from '../db/index.js';
import {
  EXPORT_TABLES,
  EXPORT_FORMAT_VERSION,
  IMPORT_ORDER,
  historyFileTables,
} from '../db/exportSchema.js';
import {
  seedAllBuffersDirty,
  clearNoiseCursorForUser,
  beginImport,
  endImport,
} from '../db/retention.js';
import { getOption } from './settingsRegistry.js';
import {
  FORMERLY_THEMED_KEYS,
  isBuiltinThemeId,
  THEME_POINTER_KEYS,
} from '../../shared/themePresets.js';
import { activeSavedThemeId, liftFontValues } from '../db/unthemeFontRendering.js';
import themesService from './themesService.js';
import avatarSetsService, { AVATAR_SET_POINTER_KEY } from './avatarSetsService.js';
import {
  AVATAR_SET_IMAGE_MAX_BYTES,
  AVATAR_SET_MAX_TILES,
  AVATAR_SET_UNPACKED_MAX_BYTES,
} from '../../shared/avatarSets.js';
import { currentAvatarSetId, isBuiltinAvatarSetId } from '../../shared/avatarTiles.js';
import {
  CTCP_MSGBUFFER_KEY,
  CTCP_MSGBUFFER_RENAMED,
  LAYOUT_SETTING_KEY,
  currentLayoutValue,
  currentSettingKey,
  withCurrentSettingKeys,
} from '../../shared/settingsRenames.js';
import { encryptSecret } from '../utils/secretCrypto.js';
import {
  importRow as importBufferRow,
  reopen as reopenBuffer,
  ensureServerBuffer,
  ensureSystemBuffer,
  foldTargetFor,
  invalidateCasemappingCache,
} from '../db/buffers.js';
import { resolveBuffer } from '../db/bufferResolve.js';
import { listBufferTargets, hasMessageForTarget } from '../db/messages.js';
import { resolveOrMintForInsert } from '../db/bufferResolve.js';
import { seedReactionUse } from '../db/seedReactionUse.js';
import { migrateSmartFilterToEventMode } from '../db/migrateEventMode.js';
import ignoreRulesService from './rules/ignoreRulesService.js';
import type { IgnorePatternKind } from '../db/ignoredMasks.js';
import { timeSyncWork } from './syncWork.js';

// Messages per transaction between event-loop yields. A batch also ends at
// ImportLimits.messageBatchChars, whichever comes first.
const MESSAGE_BATCH = 1000;

// Memory bounds on an archive. DEFLATE reaches ~1000:1 on repetitive JSON, so
// the upload route's cap on the compressed archive does not bound the heap.
// Each bound is on bytes read; the zip header's uncompressedSize is a claim.
export interface ImportLimits {
  manifestBytes: number;
  /** data.json and each <section>.json, read whole. */
  jsonBytes: number;
  thumbnailBytes: number;
  /** All thumbnails together: they are held until phase C. */
  thumbnailsTotalBytes: number;
  ndjsonLineBytes: number;
  /**
   * Text held in one batch of messages.ndjson lines, in UTF-16 units (what the
   * heap holds; never more than the bytes read). The line that passes it is the
   * batch's last, so a batch can run over by one line.
   */
  messageBatchChars: number;
  entries: number;
}

export const DEFAULT_IMPORT_LIMITS: ImportLimits = {
  manifestBytes: 64 * 1024,
  jsonBytes: 256 * 1024 * 1024,
  thumbnailBytes: 2 * 1024 * 1024,
  thumbnailsTotalBytes: 256 * 1024 * 1024,
  ndjsonLineBytes: 1024 * 1024,
  messageBatchChars: 8 * 1024 * 1024,
  entries: 100_000,
};

interface ExportTableDefFull {
  mode: string;
  scope: string;
  columns: string[];
  section?: string;
  pk?: string;
  blobColumns?: string[];
  encryptedColumns?: string[];
  rekeyOnImport?: boolean;
  fkRekey?: Record<string, string>;
  // FK columns set to NULL, rather than dropping the row, when the referenced
  // id is unmapped.
  fkRekeyNullable?: string[];
  // A row that collides on a UNIQUE key is skipped rather than failing the import.
  insertOrIgnore?: boolean;
}

export class ImportError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// Reads the central directory only. Entries stay valid for openReadStream
// while the ZipFile is open, so they can be read in any order.
function openZipEntries(
  zipPath: string,
  maxEntries: number,
): Promise<{ zip: ZipFile; entries: Map<string, Entry> }> {
  return new Promise((resolve, reject) => {
    // autoClose would close the ZipFile when enumeration ends, and every later
    // openReadStream would throw. importFromZipFile closes it.
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err || !zip) {
        reject(new ImportError('not_a_zip', 'file is not a valid zip archive'));
        return;
      }
      const entries = new Map<string, Entry>();
      // Directories count too: each record is parsed on the event loop.
      let seen = 0;
      // A bad record in the central directory. As below, the caller never gets
      // the ZipFile, and with autoClose off yauzl leaves it open.
      zip.on('error', () => {
        zip.close();
        reject(new ImportError('not_a_zip', 'file is not a valid zip archive'));
      });
      zip.on('entry', (entry: Entry) => {
        seen += 1;
        if (seen > maxEntries) {
          // Rejecting here means the caller never gets the ZipFile to close.
          zip.close();
          reject(
            new ImportError('too_many_entries', `archive has more than ${maxEntries} entries`),
          );
          return;
        }
        if (!entry.fileName.endsWith('/')) entries.set(entry.fileName, entry);
        zip.readEntry();
      });
      zip.on('end', () => resolve({ zip, entries }));
      zip.readEntry();
    });
  });
}

function openEntryStream(zip: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) reject(err || new Error('failed to open zip entry'));
      else resolve(stream);
    });
  });
}

async function readEntryBuffer(zip: ZipFile, entry: Entry): Promise<Buffer>;
async function readEntryBuffer(zip: ZipFile, entry: Entry, max: number): Promise<Buffer | null>;
// With `max`, an entry whose bytes run past it answers null.
async function readEntryBuffer(zip: ZipFile, entry: Entry, max?: number): Promise<Buffer | null> {
  const stream = await openEntryStream(zip, entry);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (max !== undefined && size > max) {
      (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      return null;
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readEntryBounded(
  zip: ZipFile,
  entry: Entry,
  label: string,
  max: number,
): Promise<Buffer> {
  const buf = await readEntryBuffer(zip, entry, max);
  if (buf === null) {
    throw new ImportError('entry_too_large', `${label} is larger than ${max} bytes`);
  }
  return buf;
}

// ndjsonLines buffers a line until its newline arrives, so one newline-less line
// would be the whole entry in memory. Ends the stream once a line passes `max`;
// the caller checks `overflowed()` after the last line.
function boundLineLength(
  input: NodeJS.ReadableStream,
  max: number,
): { stream: Transform; overflowed: () => boolean } {
  let run = 0;
  let overflowed = false;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      let pos = 0;
      let over = false;
      while (pos < chunk.length) {
        // ndjsonLines ends a line at \n or \r, so a bare \r counts too.
        const lf = chunk.indexOf(10, pos);
        const cr = chunk.indexOf(13, pos);
        const term = lf === -1 ? cr : cr === -1 ? lf : Math.min(lf, cr);
        const end = term === -1 ? chunk.length : term;
        run += end - pos;
        if (run > max) {
          over = true;
          break;
        }
        if (term === -1) break;
        run = 0;
        pos = term + 1;
      }
      if (over) {
        overflowed = true;
        input.unpipe(stream);
        (input as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
        callback();
        stream.end();
        return;
      }
      callback(null, chunk);
    },
  });
  // pipe() installs no error handler on its source, and yauzl reports a corrupt
  // entry as an 'error' on the entry stream: unhandled, an uncaughtException.
  // Forwarded so the line reader sees it.
  input.on('error', (err) => stream.destroy(err as Error));
  input.pipe(stream);
  return { stream, overflowed: () => overflowed };
}

// Not readline: it also ends a line at U+2028 and U+2029, which JSON allows
// raw inside a string, so one message holding either arrived in pieces. A raw
// \r or \n cannot be inside a JSON string. A \r\n pair yields an empty line,
// which the caller skips.
async function* ndjsonLines(input: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  for await (const chunk of input) {
    const parts = (rest + decoder.write(chunk)).split(/[\r\n]/);
    rest = parts.pop() ?? '';
    yield* parts;
  }
  rest += decoder.end();
  if (rest) yield rest;
}

function parseJson<T>(buf: Buffer, code: string, label: string): T {
  try {
    return JSON.parse(buf.toString('utf8')) as T;
  } catch (_) {
    throw new ImportError(code, `${label} is not valid JSON`);
  }
}

// Empty means no networks. user_settings is not checked: the client syncs
// system.timezone on every bootstrap, so a fresh account has a row there.
export function accountIsEmpty(userId: number): boolean {
  const row = db.prepare('SELECT COUNT(*) AS n FROM networks WHERE user_id = ?').get(userId) as {
    n: number;
  };
  return row.n === 0;
}

// Skips an autoincrement PK so the target DB assigns a fresh id.
function buildInsertStatement(
  table: string,
  def: ExportTableDefFull,
): { stmt: Statement; cols: string[] } {
  const skipCols = new Set<string>();
  if (def.pk) skipCols.add(def.pk);
  if (def.blobColumns) for (const c of def.blobColumns) skipCols.add(c);

  const cols = def.columns.filter((c) => !skipCols.has(c));
  const placeholders = cols.map(() => '?').join(', ');
  const verb = def.insertOrIgnore ? 'INSERT OR IGNORE' : 'INSERT';
  const sql = `${verb} INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`;
  return { stmt: db.prepare(sql), cols };
}

function rekeyRow(
  row: Record<string, unknown>,
  def: ExportTableDefFull,
  idMaps: Record<string, Map<unknown, unknown>>,
  targetUserId: number,
): Record<string, unknown> {
  const out = { ...row };
  if (!def.fkRekey) return out;
  const nullable = new Set(def.fkRekeyNullable ?? []);
  for (const [col, target] of Object.entries(def.fkRekey)) {
    if (out[col] == null) continue;
    if (target === 'users') {
      out[col] = targetUserId;
    } else {
      const map = idMaps[target];
      const mapped = map ? map.get(out[col]) : undefined;
      if (mapped === undefined) {
        out[col] = nullable.has(col) ? null : undefined;
      } else {
        out[col] = mapped;
      }
    }
  }
  return out;
}

// What a column takes when an archive predates it: the table's own default.
// Binding NULL for a NOT NULL column would refuse the row and the whole restore.
// Only literal defaults (a number or a quoted string) are honoured.
const tableDefaults = new Map<string, Map<string, unknown>>();
function columnDefaults(table: string): Map<string, unknown> {
  let defaults = tableDefaults.get(table);
  if (defaults) return defaults;
  defaults = new Map();
  const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    notnull: number;
    dflt_value: string | null;
  }>;
  for (const col of info) {
    const raw = col.dflt_value;
    if (!col.notnull || raw === null) continue;
    if (/^-?\d+(\.\d+)?$/.test(raw)) defaults.set(col.name, Number(raw));
    else if (/^'.*'$/s.test(raw)) defaults.set(col.name, raw.slice(1, -1).replace(/''/g, "'"));
  }
  tableDefaults.set(table, defaults);
  return defaults;
}

function insertOne(stmt: Statement, cols: string[], row: Record<string, unknown>): RunResult {
  const args = cols.map((c) => (c in row ? row[c] : null));
  return stmt.run(...args);
}

function dependsOnMessages(def: ExportTableDefFull): boolean {
  return !!(def.fkRekey && Object.values(def.fkRekey).includes('messages'));
}

// The buffer_id-keyed view-state tables (schema 18), which get the v1-archive
// name→id derivation.
const SATELLITE_BUFFER_TABLES = new Set([
  'buffer_reads',
  'input_history',
  'pinned_buffers',
  'nicklist_collapsed',
  'channel_notify_settings',
  'user_drafts',
]);

/** Resolves an archive row's (networkId, target) to a buffer id; networkId is
 *  already this install's. Sentinel targets attach to this install's consoles. */
function resolveArchiveBufferId(
  userId: number,
  networkId: number | null,
  target: string,
): number | undefined {
  if (!target) return undefined;
  if (target.startsWith(':')) {
    if (networkId == null || target === ':system:') return ensureSystemBuffer(userId).id;
    return ensureServerBuffer(networkId)?.id;
  }
  if (networkId == null) return undefined;
  return resolveBuffer(userId, networkId, target)?.id;
}

// Caller runs this inside a transaction.
function insertTable(
  table: string,
  data: Record<string, Record<string, unknown>[]>,
  idMaps: Record<string, Map<unknown, unknown>>,
  counts: Record<string, number>,
  targetUserId: number,
): void {
  const def = EXPORT_TABLES[table as keyof typeof EXPORT_TABLES] as ExportTableDefFull;
  const rows = data[table] || [];
  const { stmt, cols } = buildInsertStatement(table, def);

  // Settings keys the archive holds under their current name. Where it also
  // holds a key's old name, that row is dropped: re-keyed, it would land on the
  // same (user, key) twice.
  const currentKeys =
    table === 'user_settings'
      ? new Set(
          rows
            .map((r) => r?.key)
            .filter((k) => typeof k === 'string' && currentSettingKey(k) === k),
        )
      : null;

  let inserted = 0;
  for (const original of rows) {
    const row = rekeyRow(original, def, idMaps, targetUserId);

    for (const [col, value] of columnDefaults(table)) {
      if (row[col] === undefined) row[col] = value;
    }

    // target_folded is derived state, recomputed so an edited archive cannot plant
    // a row the folded lookups never find. Folded per network (#707): networks
    // import first, and a plain toLowerCase would mint duplicate buffers mid-restore.
    if (table === 'buffers') {
      row.target_folded = foldTargetFor(
        (row.network_id as number | null) ?? null,
        String(row.target ?? ''),
      );
      // Sentinel rows (:system:, :server:<id>) are install-local: the account
      // already owns its :system: row (a second violates idx_buffers_key), and
      // ':server:<id>' embeds the source install's network id.
      if (String(row.target ?? '').startsWith(':')) continue;
    }

    // v1 archives carry (network_id, target) instead of buffer_id. Derived from
    // the already-imported buffers; the old network id maps through idMaps.networks
    // because most of these tables have no network_id column.
    if (SATELLITE_BUFFER_TABLES.has(table) && row.buffer_id === undefined) {
      const target = typeof original.target === 'string' ? original.target : '';
      const oldNet = original.network_id;
      const mappedNet =
        oldNet == null ? null : (idMaps.networks?.get(oldNet) as number | undefined);
      if (oldNet != null && mappedNet === undefined) continue; // network wasn't imported
      row.buffer_id = resolveArchiveBufferId(targetUserId, mappedNet ?? null, target);
      if (row.buffer_id === undefined) continue;
      if (table === 'pinned_buffers' && row.network_id == null) row.network_id = mappedNet;
    }

    // The export carries at-rest secrets as plaintext; re-encrypted on a keyed
    // (hosted) cell. No-op without a key.
    if (def.encryptedColumns) {
      for (const col of def.encryptedColumns) {
        if (typeof row[col] === 'string') row[col] = encryptSecret(row[col] as string);
      }
    }

    // A required FK left undefined means its row was not in the export.
    let drop = false;
    if (def.fkRekey) {
      for (const col of Object.keys(def.fkRekey)) {
        if (row[col] === undefined) {
          drop = true;
          break;
        }
      }
    }
    if (drop) continue;

    // uploads.uploader_id is an uploader_config row id inside a settings value,
    // so the column FK rekey cannot see it (#514). Unmapped means an instance
    // uploader, which is never exported: the setting drops.
    if (table === 'user_settings' && row.key === 'uploads.uploader_id') {
      let oldId: unknown;
      try {
        oldId = JSON.parse(String(row.value));
      } catch {
        continue;
      }
      const mapped = idMaps.uploader_config?.get(oldId);
      if (mapped === undefined) continue;
      row.value = JSON.stringify(mapped);
    }

    // Theme pointers: the value is a user_themes row id as a decimal string, or a
    // built-in id, which travels as-is. An unmapped pointer drops to the default.
    if (
      table === 'user_settings' &&
      typeof row.key === 'string' &&
      THEME_POINTER_KEYS.includes(row.key)
    ) {
      let oldId: unknown;
      try {
        oldId = JSON.parse(String(row.value));
      } catch {
        continue;
      }
      if (typeof oldId !== 'string') continue;
      if (!isBuiltinThemeId(oldId)) {
        // Only a canonical decimal string is a pointer: '012' or '2e0' never resolved
        // on any client, and Number() would turn a dead value into a live pointer.
        const n = Number(oldId);
        if (!Number.isInteger(n) || String(n) !== oldId) continue;
        const mapped = idMaps.user_themes?.get(n);
        if (mapped === undefined) continue;
        row.value = JSON.stringify(String(mapped));
      }
    }

    // An archive from before the layout rename (schema v28): the setting moves to
    // its current key and the layout to its new name, or drops where the old
    // choice is gone.
    if (table === 'user_settings' && typeof row.key === 'string') {
      const now = currentSettingKey(row.key);
      if (now !== row.key && currentKeys?.has(now)) continue;
      row.key = now;
      if (row.key === LAYOUT_SETTING_KEY) {
        let was: unknown;
        try {
          was = JSON.parse(String(row.value));
        } catch {
          continue;
        }
        const now = currentLayoutValue(was);
        if (now === null) continue;
        row.value = JSON.stringify(now);
      }
      // An archive from before 2.10.0 may hold ctcp.msgbuffer's `private`, now `auto`,
      // the default: the row drops. Here and not after the load: the message phase
      // yields, and a client reading settings then would be handed a choice the
      // registry does not have.
      if (
        row.key === CTCP_MSGBUFFER_KEY &&
        row.value === JSON.stringify(CTCP_MSGBUFFER_RENAMED.from)
      ) {
        continue;
      }
    }

    // The avatar-set pointer (#607): same shape as the theme pointers. An id from
    // before Initial and Plain were sets maps to its set.
    if (
      table === 'user_settings' &&
      typeof row.key === 'string' &&
      row.key === AVATAR_SET_POINTER_KEY
    ) {
      let oldId: unknown;
      try {
        oldId = JSON.parse(String(row.value));
      } catch {
        continue;
      }
      if (typeof oldId !== 'string') continue;
      if (oldId !== currentAvatarSetId(oldId)) {
        row.value = JSON.stringify(currentAvatarSetId(oldId));
      } else if (!isBuiltinAvatarSetId(oldId)) {
        const n = Number(oldId);
        if (!Number.isInteger(n) || String(n) !== oldId) continue;
        const mapped = idMaps.avatar_sets?.get(n);
        if (mapped === undefined) continue;
        row.value = JSON.stringify(String(mapped));
      }
    }

    // Saved themes go through the service so an edited archive cannot plant what
    // POST /api/themes would reject, or abort the import on the NOCASE UNIQUE name.
    // An invalid theme drops alone and its pointer falls back to the default.
    if (table === 'user_themes') {
      let values: unknown;
      try {
        values = JSON.parse(String(row.values_json));
      } catch {
        continue;
      }
      // Renamed first: the service drops a key it does not know.
      if (values && typeof values === 'object' && !Array.isArray(values)) {
        values = withCurrentSettingKeys(values as Record<string, unknown>);
      }
      // A pre-v30 archive holds font size, weight and smoothing inside its themes,
      // and the service drops those. Kept by the theme's archive id for the lift
      // after the settings are in; a theme holding nothing else does not survive.
      if (
        values &&
        typeof values === 'object' &&
        FORMERLY_THEMED_KEYS.some((key) => key in (values as object))
      ) {
        idMaps.user_theme_fonts ??= new Map();
        idMaps.user_theme_fonts.set(original.id, values);
      }
      const result = themesService.create(row.user_id as number, { name: row.name, values });
      if (!result.ok) continue;
      idMaps.user_themes ??= new Map();
      idMaps.user_themes.set(original.id, result.theme.id);
      inserted += 1;
      continue;
    }

    // Ignore rules go through the service so an archive cannot plant an
    // unvalidated regex (ReDoS), a non-ISO expires_at that never lapses, or a
    // duplicate. Rows carrying only mask/created_at become ALL-level substring rules.
    if (table === 'ignored_masks') {
      const csv = (v: unknown): string[] | null =>
        typeof v === 'string' && v ? v.split(',').filter(Boolean) : null;
      const result = ignoreRulesService.add(row.user_id as number, row.network_id as number, {
        mask: typeof row.mask === 'string' ? row.mask : null,
        channels: csv(row.channels),
        pattern: typeof row.pattern === 'string' ? row.pattern : null,
        patternKind: ((row.pattern_kind as IgnorePatternKind) || 'substr') as IgnorePatternKind,
        levels: csv(row.levels) ?? ['ALL'],
        isExcept: row.is_except === 1 || row.is_except === true,
        expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
      });
      if (result.ok) inserted += 1;
      continue;
    }

    // nick_folded is derived state, folded as db/reactions.ts addReaction folds
    // it; an edited archive could otherwise plant a reaction unreact never matches.
    if (table === 'message_reactions') {
      row.nick_folded = String(row.nick ?? '').toLowerCase();
    }

    const result = insertOne(stmt, cols, row);
    if (result.changes === 0) continue; // insertOrIgnore skipped a duplicate

    if (def.rekeyOnImport && def.pk) {
      idMaps[table] ??= new Map();
      idMaps[table].set(original[def.pk], result.lastInsertRowid);
    }
    inserted += 1;
  }
  counts[table] = inserted;
}

// Builds buffers-registry rows for an archive that predates the registry,
// mirroring the schema-16 backfill. Canonical casing is first-seen
// (listBufferTargets is target ASC).
function convertLegacyBuffers(
  data: Record<string, Record<string, unknown>[]>,
  idMaps: Record<string, Map<unknown, unknown>>,
  counts: Record<string, number>,
  targetUserId: number,
): void {
  // Detected by the legacy tables, not an empty data.buffers: a modern archive
  // with zero buffer rows must not get rows synthesized from its messages.
  if (!('channels' in data) && !('closed_buffers' in data)) return;
  const legacyChannels = data.channels || [];
  const legacyClosed = data.closed_buffers || [];
  const networkMap = idMaps.networks;
  if (!networkMap || (!legacyChannels.length && !legacyClosed.length && !networkMap.size)) return;

  let converted = 0;
  // The message stream minted these rows closed, and the import conflict
  // policy never flips closed to open, so reopen explicitly.
  for (const newNetworkId of networkMap.values()) {
    for (const target of listBufferTargets(newNetworkId as number)) {
      if (target.startsWith(':')) continue; // sentinel rows keep their own state
      importBufferRow({
        userId: targetUserId,
        networkId: newNetworkId as number,
        target,
        state: 'open',
      });
      reopenBuffer(targetUserId, newNetworkId as number, target);
      converted += 1;
    }
  }
  // A history-less channel is closed with NULL closed_at: never surfaced.
  for (const ch of legacyChannels) {
    const networkId = networkMap.get(ch.network_id);
    if (networkId === undefined || typeof ch.name !== 'string' || !ch.name) continue;
    importBufferRow({
      userId: targetUserId,
      networkId: networkId as number,
      target: ch.name,
      kind: 'channel',
      state: hasMessageForTarget(networkId as number, ch.name) ? 'open' : 'closed',
      autojoin: ch.joined === 1 || ch.joined === true,
      key: typeof ch.key === 'string' ? ch.key : null,
    });
    converted += 1;
  }
  // Last, so closed flags win.
  for (const cb of legacyClosed) {
    const networkId = networkMap.get(cb.network_id);
    if (networkId === undefined || typeof cb.target !== 'string' || !cb.target) continue;
    importBufferRow({
      userId: targetUserId,
      networkId: networkId as number,
      target: cb.target,
      state: 'closed',
      closedAt: typeof cb.closed_at === 'string' ? cb.closed_at : null,
    });
    converted += 1;
  }
  if (converted > 0) counts.buffers = (counts.buffers ?? 0) + converted;
}

// Groups lines into batches of at most `maxLines`, ended early once a batch
// holds `maxChars` of text: 1,000 lines at the line bound would be a gigabyte.
export async function* batchLines(
  lines: AsyncIterable<string>,
  maxLines: number,
  maxChars: number,
): AsyncGenerator<string[]> {
  let batch: string[] = [];
  let chars = 0;
  for await (const line of lines) {
    batch.push(line);
    chars += line.length;
    if (batch.length >= maxLines || chars >= maxChars) {
      yield batch;
      batch = [];
      chars = 0;
    }
  }
  if (batch.length) yield batch;
}

// Yields between batches so a large restore does not stall the event loop.
async function streamMessagesInBatches(
  zip: ZipFile,
  entry: Entry,
  targetUserId: number,
  idMaps: Record<string, Map<unknown, unknown>>,
  limits: Pick<ImportLimits, 'ndjsonLineBytes' | 'messageBatchChars'>,
): Promise<number> {
  const maxLineBytes = limits.ndjsonLineBytes;
  const def = EXPORT_TABLES.messages as ExportTableDefFull;
  // buffer_id is not an archive column (ids are install-local) but must never
  // be NULL: a row without one is invisible to every id-keyed read. Resolved
  // against the buffers rows Phase A imported.
  const defWithBufferId = { ...def, columns: [...def.columns, 'buffer_id'] };
  const { stmt, cols } = buildInsertStatement('messages', defWithBufferId);
  const messagesMap = idMaps.messages;
  let inserted = 0;

  const flush = db.transaction((lines: string[]) => {
    for (const line of lines) {
      if (line.length === 0) continue;
      let original: Record<string, unknown>;
      try {
        original = JSON.parse(line) as Record<string, unknown>;
      } catch (_) {
        throw new ImportError('bad_messages', 'messages.ndjson contains a non-JSON line');
      }
      const row = rekeyRow(original, def, idMaps, targetUserId);
      // Unmapped network: drop the row.
      if (row.network_id === undefined) continue;
      // Null when its rule was not exported.
      if (row.matched_rule_id === undefined) row.matched_rule_id = null;
      // The columns below are NOT NULL and absent from older archives.
      if (row.from_ignored === undefined) row.from_ignored = 0;
      if (row.mirrored === undefined) row.mirrored = 0;
      // 1 matches the column default: old history all counts as notable (#470).
      if (row.notable === undefined) row.notable = 1;
      if (row.reply_to_self === undefined) row.reply_to_self = 0;
      row.buffer_id = resolveOrMintForInsert(row.network_id as number, String(row.target ?? ''));
      const result = insertOne(stmt, cols, row);
      // Held until phase C, so only what an export writes: a number. Any other
      // id (a megabyte string a line, in an archive built for it) is not kept,
      // and nothing can refer to its row.
      if (typeof original.id === 'number') messagesMap.set(original.id, result.lastInsertRowid);
      inserted += 1;
    }
  });

  const input = await openEntryStream(zip, entry);
  const bounded = boundLineLength(input, maxLineBytes);
  try {
    const batches = batchLines(
      ndjsonLines(bounded.stream),
      MESSAGE_BATCH,
      limits.messageBatchChars,
    );
    for await (const batch of batches) {
      // The stream ends at an overlong line, whose head arrives as a last line:
      // it is not JSON, and the bound is what the archive broke.
      if (bounded.overflowed()) break;
      timeSyncWork('import messages', () => flush(batch));
      await yieldToEventLoop();
    }
  } finally {
    // A throw out of the loop destroys only the transform. yauzl holds the
    // archive's file open while an entry stream lives, past zip.close(). Nothing
    // to do after a full read: both streams have ended.
    (input as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
    bounded.stream.destroy();
  }
  if (bounded.overflowed()) {
    throw new ImportError(
      'entry_too_large',
      `messages.ndjson has a line longer than ${maxLineBytes} bytes`,
    );
  }
  return inserted;
}

// Rolls a partial import back to an empty account for a retry. Deleting
// networks cascades the network-scoped tables; the rest are cleared here.
// Must cover every importable user-scoped root in EXPORT_TABLES.
function resetImportedData(userId: number): void {
  // The rollback reverts sqlite_sequence, so the next network reuses ids
  // still cached with the rolled-back casemappings.
  invalidateCasemappingCache();
  const wipe = db.transaction(() => {
    db.prepare('DELETE FROM networks WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM highlight_rules WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM user_aliases WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM user_themes WHERE user_id = ?').run(userId);
    // Categories outlive their buffers and their names are unique: one left
    // here fails the retry's insert.
    db.prepare('DELETE FROM buffer_categories WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM sidebar_sections WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM reaction_use WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM avatar_sets WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM upload_history WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM network_away_state WHERE user_id = ?').run(userId);
    // App-scoped rows (network_id NULL) do not cascade with networks and would
    // hit the idx_buffers_key UNIQUE constraint on retry.
    db.prepare('DELETE FROM buffers WHERE user_id = ?').run(userId);
    // Does not cascade with networks. Scoped to 'user': the instance's rows are
    // not this user's to wipe.
    db.prepare("DELETE FROM uploader_config WHERE scope = 'user' AND owner_user_id = ?").run(
      userId,
    );
  });
  timeSyncWork('import wipe', wipe);
}

export interface ImportResult {
  manifest: Record<string, unknown>;
  counts: Record<string, number>;
  thumbnailsAttached: number;
}

export async function importFromZipFile(
  targetUserId: number,
  zipPath: string,
  limits: ImportLimits = DEFAULT_IMPORT_LIMITS,
): Promise<ImportResult> {
  // Reads the central directory only, bounded by limits.entries.
  const { zip, entries } = await openZipEntries(zipPath, limits.entries);
  // Pauses the retention sweeper for the duration.
  beginImport();
  try {
    // Before any entry body is read, so an account the import would refuse
    // cannot make it inflate the archive.
    if (!accountIsEmpty(targetUserId)) {
      throw new ImportError(
        'account_not_empty',
        'target account already has data; imports require a fresh account',
      );
    }

    const manifestEntry = entries.get('manifest.json');
    if (!manifestEntry) {
      throw new ImportError('missing_manifest', 'archive does not contain manifest.json');
    }
    const manifest = parseJson<Record<string, unknown>>(
      await readEntryBounded(zip, manifestEntry, 'manifest.json', limits.manifestBytes),
      'bad_manifest',
      'manifest.json',
    );
    if (typeof manifest.export_format_version !== 'number') {
      throw new ImportError('bad_manifest', 'manifest is missing export_format_version');
    }
    if (manifest.export_format_version > EXPORT_FORMAT_VERSION) {
      throw new ImportError(
        'format_too_new',
        `archive uses export_format_version ${manifest.export_format_version}; this server understands up to ${EXPORT_FORMAT_VERSION}`,
      );
    }

    const dataEntry = entries.get('data.json');
    if (!dataEntry) {
      throw new ImportError('missing_data', 'archive does not contain data.json');
    }
    const data = parseJson<Record<string, Record<string, unknown>[]>>(
      await readEntryBounded(zip, dataEntry, 'data.json', limits.jsonBytes),
      'bad_data',
      'data.json',
    );

    // Optional per-section files: bookmarks, reactions (#992). data.json never
    // carries these tables.
    for (const [table, def] of historyFileTables()) {
      const name = `${def.section}.json`;
      const entry = entries.get(name);
      if (!entry) continue;
      data[table] = parseJson<Record<string, unknown>[]>(
        await readEntryBounded(zip, entry, name, limits.jsonBytes),
        `bad_${def.section}`,
        name,
      );
    }

    // Read up front: Phase C applies them in a synchronous transaction. .jpg is
    // the pre-#560 format; the extension only locates the entry. An oversize or
    // over-budget thumbnail is skipped, not fatal.
    const thumbs = new Map<number, Buffer>();
    let thumbBytes = 0;
    for (const [name, entry] of entries) {
      const m = name.match(/^thumbnails\/(\d+)\.(?:jpg|webp)$/);
      if (!m) continue;
      if (entry.uncompressedSize > limits.thumbnailBytes) continue;
      if (thumbBytes + entry.uncompressedSize > limits.thumbnailsTotalBytes) continue;
      const buf = await readEntryBuffer(zip, entry, limits.thumbnailBytes);
      if (buf === null) continue;
      thumbBytes += buf.length;
      thumbs.set(parseInt(m[1], 10), buf);
    }
    // Avatar set tiles (#607) go back through the service, which re-judges
    // every image like an upload. Bounded like one too: only sets data.json
    // names, the tile limit per set, each entry no larger than one image, and
    // the total no larger than one upload may unpack to.
    const avatarTiles = new Map<number, Array<{ name: string; data: Buffer }>>();
    const archivedSets = new Set(
      ((data.avatar_sets ?? []) as Array<Record<string, unknown>>)
        .map((row) => Number(row?.id))
        .filter((id) => Number.isInteger(id)),
    );
    let tileBytes = 0;
    for (const [name, entry] of entries) {
      const m = name.match(/^avatar_sets\/(\d+)\/(\d{3})\.webp$/);
      if (!m) continue;
      const setId = parseInt(m[1], 10);
      if (!archivedSets.has(setId)) continue;
      const list = avatarTiles.get(setId) ?? [];
      if (list.length >= AVATAR_SET_MAX_TILES) continue;
      if (entry.uncompressedSize > AVATAR_SET_IMAGE_MAX_BYTES) continue;
      if (tileBytes + entry.uncompressedSize > AVATAR_SET_UNPACKED_MAX_BYTES) break;
      const buf = await readEntryBuffer(zip, entry, AVATAR_SET_IMAGE_MAX_BYTES);
      if (!buf) continue;
      tileBytes += buf.length;
      list.push({ name: m[2], data: buf });
      avatarTiles.set(setId, list);
    }

    const counts: Record<string, number> = {};
    const idMaps: Record<string, Map<unknown, unknown>> = {};
    let thumbnailsAttached = 0;

    const avatarSetIds = new Map<unknown, unknown>();
    try {
      // Avatar sets (#607) go in ahead of Phase A: the image normaliser is async
      // and Phase A is one synchronous transaction. Inside the try so a failure
      // rolls them back too. The wipe keeps a retry off the NOCASE UNIQUE name.
      db.prepare('DELETE FROM avatar_sets WHERE user_id = ?').run(targetUserId);
      for (const row of (data.avatar_sets ?? []) as Array<Record<string, unknown>>) {
        if (!row || typeof row !== 'object') continue;
        const oldId = Number(row.id);
        if (!Number.isInteger(oldId)) continue;
        const tiles = avatarTiles.get(oldId) ?? [];
        let result = await avatarSetsService.createFromImages(targetUserId, row.name, tiles);
        // Plain and Initial are the bundled sets' names; an upload carrying one
        // is renamed.
        if (
          !result.ok &&
          typeof row.name === 'string' &&
          ['plain', 'initial'].includes(row.name.trim().toLowerCase())
        ) {
          result = await avatarSetsService.createFromImages(
            targetUserId,
            `${row.name.trim()} (uploaded)`,
            tiles,
          );
        }
        if (result.ok) avatarSetIds.set(row.id, result.set.id);
      }

      // Phase A: data.json tables that do not depend on messages.
      const phaseA = db.transaction(() => {
        // Import replaces, it does not merge. accountIsEmpty only checks
        // networks, so the account can still hold settings (an auto-synced
        // system.timezone), themes, aliases and categories with unique names,
        // and a number on its system buffer that the archive gives another.
        db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(targetUserId);
        // A value set on the system buffer, which the import keeps (#1768).
        db.prepare('DELETE FROM buffer_settings WHERE user_id = ?').run(targetUserId);
        db.prepare('DELETE FROM user_themes WHERE user_id = ?').run(targetUserId);
        db.prepare('DELETE FROM user_aliases WHERE user_id = ?').run(targetUserId);
        db.prepare('DELETE FROM buffer_categories WHERE user_id = ?').run(targetUserId);
        db.prepare('DELETE FROM sidebar_sections WHERE user_id = ?').run(targetUserId);
        db.prepare('DELETE FROM buffer_numbers WHERE user_id = ?').run(targetUserId);
        db.prepare('DELETE FROM reaction_use WHERE user_id = ?').run(targetUserId);
        for (const table of IMPORT_ORDER) {
          const def = EXPORT_TABLES[table as keyof typeof EXPORT_TABLES] as
            | ExportTableDefFull
            | undefined;
          if (!def || def.mode === 'skip') continue;
          if (def.section && def.section !== 'data') continue;
          if (dependsOnMessages(def)) continue;
          if (table === 'avatar_sets') {
            // Already ingested above; only the id map is needed here.
            idMaps.avatar_sets = avatarSetIds;
            counts.avatar_sets = avatarSetIds.size;
            continue;
          }
          insertTable(table, data, idMaps, counts, targetUserId);
        }
        // The v30 migration for an older archive: the active theme's font values
        // become the user's settings. After the loop, so the archive's own settings
        // win. The active theme is read from the archive's settings, by its ids:
        // a theme that did not survive has no new id and its pointer was dropped.
        const fonts = idMaps.user_theme_fonts as Map<unknown, Record<string, unknown>> | undefined;
        if (fonts?.size) {
          const archived = new Map<string, unknown>();
          for (const row of data.user_settings || []) {
            if (typeof row.key !== 'string') continue;
            try {
              archived.set(row.key, JSON.parse(String(row.value)));
            } catch {
              // Unreadable: as good as absent.
            }
          }
          const active = activeSavedThemeId((key) => archived.get(key));
          const values = active === null ? undefined : fonts.get(active);
          if (values) liftFontValues(db, targetUserId, values);
        }
      });
      timeSyncWork('import tables', phaseA);

      // Phase B: messages.ndjson.
      idMaps.messages = new Map();
      const messagesEntry = entries.get('messages.ndjson');
      counts.messages = messagesEntry
        ? await streamMessagesInBatches(zip, messagesEntry, targetUserId, idMaps, limits)
        : 0;

      // Phase C: the tables that hang off messages, then thumbnails.
      const phaseC = db.transaction(() => {
        for (const table of IMPORT_ORDER) {
          const def = EXPORT_TABLES[table as keyof typeof EXPORT_TABLES] as
            | ExportTableDefFull
            | undefined;
          if (!def || def.mode === 'skip') continue;
          if (def.section === 'messages') continue;
          if (!dependsOnMessages(def)) continue;
          insertTable(table, data, idMaps, counts, targetUserId);
        }

        if (idMaps.upload_history && thumbs.size) {
          const update = db.prepare('UPDATE upload_history SET thumbnail = ? WHERE id = ?');
          for (const [oldId, buf] of thumbs) {
            const newId = idMaps.upload_history.get(oldId);
            if (newId == null) continue;
            update.run(buf, newId);
            thumbnailsAttached += 1;
          }
        }

        // A legacy archive's buffer existence is its message history, so this
        // runs after the message stream.
        convertLegacyBuffers(data, idMaps, counts, targetUserId);

        // A pre-#666 archive carries a chat.smart_filter row the boot migration
        // has already retired everywhere else. Idempotent.
        migrateSmartFilterToEventMode(db);
        // An archive from before 2.10.0 has no reaction counts: seed them from
        // the reactions it brought, as the boot migration did in place (#1659).
        if (data.reaction_use === undefined) seedReactionUse(db, targetUserId);
        // chat.threads from a pre-2.9.0 archive is a row nothing reads.
        db.prepare(`DELETE FROM user_settings WHERE user_id = ? AND key = 'chat.threads'`).run(
          targetUserId,
        );
      });
      timeSyncWork('import tables', phaseC);
    } catch (err) {
      resetImportedData(targetUserId);
      if (err instanceof ImportError) throw err;
      throw new ImportError('insert_failed', `import failed: ${(err as Error).message}`);
    }

    // The message stream bypasses insertMessage, so nothing marked the imported
    // buffers for the retention sweeper. Imported noise can be older than the
    // noise-clock cursor, so forget it.
    seedAllBuffersDirty();
    clearNoiseCursorForUser(targetUserId);
    // The generic table copy enforces no value constraints: caps outside the
    // option's range (0, or minNonzero..max) drop back to inherit, so a crafted
    // archive cannot plant one the UI could not write.
    {
      const opt = getOption('data.retention.lines');
      if (opt?.type === 'int' && typeof opt.max === 'number') {
        db.prepare(
          `DELETE FROM buffer_retention
            WHERE user_id = ? AND (max_lines > ? OR (max_lines <> 0 AND max_lines < ?))`,
        ).run(targetUserId, opt.max, opt.minNonzero ?? 0);
      }
    }

    return { manifest, counts, thumbnailsAttached };
  } finally {
    endImport();
    zip.close();
  }
}

// Spills to a temp file so there is a single import implementation.
export async function importFromZipBuffer(
  targetUserId: number,
  zipBuffer: Buffer,
  limits: ImportLimits = DEFAULT_IMPORT_LIMITS,
): Promise<ImportResult> {
  const tmp = path.join(os.tmpdir(), `lurker-import-${randomBytes(8).toString('hex')}.lurk`);
  // 0600: the archive carries decrypted network passwords.
  await fs.promises.writeFile(tmp, zipBuffer, { mode: 0o600 });
  try {
    return await importFromZipFile(targetUserId, tmp, limits);
  } finally {
    await fs.promises.unlink(tmp).catch(() => {});
  }
}
