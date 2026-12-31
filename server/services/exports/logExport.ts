// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Chat logs as plain text (#1335): a zip with a folder per network and a `.txt`
// per buffer, holding the lines the message list would show, in its order.

import type { Writable } from 'stream';
import { Readable } from 'stream';
import type { Database, Statement } from 'better-sqlite3';
import { ZipArchive } from 'archiver';
import {
  eventMark,
  messageLogLine,
  type LogLineContext,
  type LogMessage,
} from '../../../shared/logLine.js';
import type { ModeChange } from '../../../shared/modes.js';
import type { Redaction } from '../../../shared/redaction.js';
import { evaluateIgnores, type CompiledIgnoreRule } from '../../../shared/ignoreMatch.js';
import {
  parseRelayChain,
  relayedByOf,
  type RelayMark,
  type RelayedBy,
} from '../../../shared/parseRelay.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { parseUserHost } from '../../../shared/userhost.js';
import { isValidTimeZone, wallClockReader } from '../../utils/timeZone.js';
import type { ExportProgressFn } from './exportService.js';
import { timeSyncWork } from '../syncWork.js';

/** Ids are checked against the user by listLogBuffers. */
export type LogScope =
  | { kind: 'buffer'; bufferId: number }
  | { kind: 'network'; networkId: number }
  | { kind: 'all' };

export interface LogBuffer {
  id: number;
  networkId: number;
  networkName: string;
  target: string;
  kind: string;
}

export interface LogExportOptions {
  // Anything that is not a valid zone means the server's.
  timeZone?: unknown;
  showEventHost?: boolean;
  showJoinAccount?: boolean;
  // False writes a mode change as its letters.
  modeWords?: boolean;
  // A network's ignore rules, globals included.
  ignoreRules?: (networkId: number) => CompiledIgnoreRule[];
  relayMark?: (networkId: number, nick: string) => RelayMark | null | undefined;
  // Injectable so a test spans pages on a handful of rows (#820).
  pageSize?: number;
}

const LOG_PAGE = 2000;

/**
 * Closed buffers are included. A row a merge is draining (#1307) is not: its
 * lines are written under the buffer they are moving to.
 */
export function listLogBuffers(db: Database, userId: number, scope: LogScope): LogBuffer[] {
  const where = ['b.user_id = ?', 'n.user_id = ?', 'b.merged_into IS NULL', "b.kind != 'system'"];
  const params: number[] = [userId, userId];
  if (scope.kind === 'buffer') {
    where.push('b.id = ?');
    params.push(scope.bufferId);
  } else if (scope.kind === 'network') {
    where.push('b.network_id = ?');
    params.push(scope.networkId);
  }
  return db
    .prepare(
      `SELECT b.id, b.network_id AS networkId, n.name AS networkName, b.target, b.kind
       FROM buffers b JOIN networks n ON n.id = b.network_id
       WHERE ${where.join(' AND ')}
       ORDER BY b.network_id, b.target_folded`,
    )
    .all(...params) as LogBuffer[];
}

// A buffer's own id and the rows still draining into it (#1307), which hold
// part of its history.
function sourceIds(db: Database, bufferId: number): number[] {
  const draining = db
    .prepare(`SELECT id FROM buffers WHERE merged_into = ? ORDER BY id`)
    .all(bufferId) as Array<{ id: number }>;
  return [...draining.map((r) => r.id), bufferId];
}

export function hasLogLines(db: Database, buffers: LogBuffer[]): boolean {
  const stmt = db.prepare(`SELECT 1 FROM messages WHERE buffer_id = ? LIMIT 1`);
  return buffers.some((b) => sourceIds(db, b.id).some((id) => stmt.get(id)));
}

/**
 * The progress denominator: stored lines read, including those an ignore rule
 * hides. Yields between buffers, since a whole account walks the message index.
 */
export async function countLogLines(db: Database, buffers: LogBuffer[]): Promise<number> {
  const stmt = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE buffer_id = ?`);
  let total = 0;
  for (const b of buffers) {
    for (const id of sourceIds(db, b.id)) total += (stmt.get(id) as { n: number }).n;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return total;
}

// Windows reserves these device names, whatever extension follows.
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

// One path segment every filesystem takes. Windows refuses a trailing dot or
// space and a device name.
function safeSegment(name: string): string {
  // By code point, so the cut never lands inside a surrogate pair.
  const cleaned = Array.from(
    // eslint-disable-next-line no-control-regex
    name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_'),
  )
    .slice(0, 100)
    .join('')
    .replace(/[. ]+$/, '');
  if (!cleaned) return '_';
  return DEVICE_NAME.test(cleaned) ? `_${cleaned}` : cleaned;
}

// Appends ` (2)`, ` (3)`… when the name is taken, compared without case.
function unique(wanted: string, taken: Set<string>, suffix = ''): string {
  let name = wanted;
  for (let n = 2; taken.has((name + suffix).toLowerCase()); n++) name = `${wanted} (${n})`;
  taken.add((name + suffix).toLowerCase());
  return name + suffix;
}

/** Each buffer's path in the zip, by buffer id: `<network>/<buffer>.txt`. */
export function logFileNames(buffers: LogBuffer[]): Map<number, string> {
  const dirs = new Map<number, string>();
  const takenDirs = new Set<string>();
  const takenFiles = new Set<string>();
  const out = new Map<number, string>();
  for (const b of buffers) {
    let dir = dirs.get(b.networkId);
    if (dir === undefined) {
      dir = unique(safeSegment(b.networkName), takenDirs);
      dirs.set(b.networkId, dir);
    }
    // The server buffer's stored name is `:server:<id>`.
    const base = b.kind === 'server' ? 'server' : safeSegment(b.target);
    out.set(b.id, unique(`${dir}/${base}`, takenFiles, '.txt'));
  }
  return out;
}

export function logBufferLabel(b: LogBuffer): string {
  return b.kind === 'server' ? 'server' : b.target;
}

interface LogRowSql {
  id: number;
  target: string;
  time: string;
  type: string;
  nick: string | null;
  text: string | null;
  self: number;
  userhost: string | null;
  extra: string | null;
  redacted_at: string | null;
  redacted_by: string | null;
  redact_reason: string | null;
  redacted_text: string | null;
}

interface ServerLogMessage extends LogMessage {
  // What the network said of a RELAYMSG line (#1700).
  relay?: RelayedBy;
  userhost: string | null;
  account?: string;
  newIdent?: string;
  newHost?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

// `extra` is JSON built from what a network sent: keys are read by name so
// none can stand in for a column, a deletion least of all.
function rowToLogMessage(row: LogRowSql): ServerLogMessage {
  let extra: Record<string, unknown> = {};
  if (row.extra) {
    try {
      const parsed: unknown = JSON.parse(row.extra);
      if (parsed && typeof parsed === 'object') extra = parsed as Record<string, unknown>;
    } catch (_) {
      /* ignore malformed */
    }
  }
  const m: ServerLogMessage = {
    type: row.type,
    nick: row.nick,
    text: row.text,
    time: row.time,
    target: row.target,
    userhost: row.userhost,
  };
  const newNick = str(extra.newNick);
  if (newNick) m.newNick = newNick;
  const kicked = str(extra.kicked);
  if (kicked) m.kicked = kicked;
  const invited = str(extra.invited);
  if (invited) m.invited = invited;
  if (Array.isArray(extra.modes)) m.modes = extra.modes as ModeChange[];
  const statusmsg = str(extra.statusmsg);
  if (statusmsg) m.statusmsg = statusmsg;
  if (extra.private === true) m.private = true;
  const account = str(extra.account);
  if (account) m.account = account;
  const newIdent = str(extra.newIdent);
  if (newIdent) m.newIdent = newIdent;
  const newHost = str(extra.newHost);
  if (newHost) m.newHost = newHost;
  const relay = relayedByOf(extra.relay);
  if (relay) m.relay = relay;
  // A deleted line's text stays on the row (#1593) and is never written.
  if (row.redacted_at) {
    const redaction: Redaction = { by: row.redacted_by ?? '', time: row.redacted_at };
    if (row.redact_reason) redaction.reason = row.redact_reason;
    m.redaction = redaction;
  }
  return m;
}

interface BufferReader {
  buffer: LogBuffer;
  isDm: boolean;
  ignoreRules: CompiledIgnoreRule[];
  relayMark: (nick: string) => RelayMark | null | undefined;
}

// Matches MessageList's ignore filter (#301): never the user's own line, and
// a deleted line is judged by what it said (#1593).
function hiddenByIgnore(row: LogRowSql, reader: BufferReader): boolean {
  if (row.self || !row.nick || reader.ignoreRules.length === 0) return false;
  return evaluateIgnores(reader.ignoreRules, {
    nick: row.nick,
    userhost: row.userhost,
    target: reader.buffer.target,
    text: row.text || row.redacted_text || '',
    type: row.type,
    isDm: reader.isDm,
  }).hide;
}

// Mirrors the client's relayBots.unwrap. A deleted line is parsed from its
// old text for the name only.
function unwrapRelay(row: LogRowSql, m: ServerLogMessage, reader: BufferReader): void {
  if ((row.type !== 'message' && row.type !== 'action') || row.self || !row.nick) return;
  // RELAYMSG (#1700): the network named the speaker; the text is not an envelope.
  if (m.relay) {
    m.relayBot = m.relay.bot;
    m.nick = m.relay.nick;
    m.relaySource = m.relay.source || null;
    return;
  }
  const outer = reader.relayMark(row.nick);
  if (!outer) return;
  const parsed = parseRelayChain(row.text || row.redacted_text || '', outer, reader.relayMark);
  if (!parsed) return;
  m.relayBot = row.nick;
  if (parsed.action) m.type = 'action';
  m.nick = parsed.nick;
  m.relaySource = parsed.source;
  if (!m.redaction) m.text = parsed.text;
}

// Null for a row the list shows nothing for.
function rowLine(
  row: LogRowSql,
  reader: BufferReader,
  ctx: LogLineContext<ServerLogMessage>,
): string | null {
  // State with no text; the list skips it too (#1518).
  if (row.type === 'usermode') return null;
  if (hiddenByIgnore(row, reader)) return null;
  const m = rowToLogMessage(row);
  unwrapRelay(row, m, reader);
  return messageLogLine(m, ctx);
}

export function logTimeZone(timeZone: unknown): string {
  return isValidTimeZone(timeZone) ? timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// `2026-12-09 12:04:05` in `timeZone`. Lines cluster within a second, so the
// last result is cached.
function logClock(timeZone: string): (iso: string | undefined) => string {
  const read = wallClockReader(timeZone);
  let lastSecond = NaN;
  let last = '';
  return (iso) => {
    const ms = iso ? Date.parse(iso) : NaN;
    if (!Number.isFinite(ms)) return '';
    const second = Math.floor(ms / 1000);
    if (second !== lastSecond) {
      const p = read(new Date(ms));
      last = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
      lastSecond = second;
    }
    return last;
  };
}

function logContext(opts: LogExportOptions, timeZone: string): LogLineContext<ServerLogMessage> {
  return {
    time: logClock(timeZone),
    prefix: (m) => eventMark(m.type),
    // A stored line does not know the nick's rank at the time.
    nickPrefix: () => '',
    hostSuffix: (m) => {
      if (!opts.showEventHost) return '';
      const { user, host } = parseUserHost(m.userhost);
      return user && host ? ` (${user}@${host})` : '';
    },
    accountSuffix: (m) => (opts.showJoinAccount && m.account ? ` [${m.account}]` : ''),
    newMask: (m) => {
      const ident = m.newIdent || '';
      const host = m.newHost || '';
      return ident && host ? `${ident}@${host}` : host || ident;
    },
    modeWords: opts.modeWords,
  };
}

export function logHeader(buffer: LogBuffer, timeZone: string): string {
  return `--- ${logBufferLabel(buffer)} on ${buffer.networkName}, times in ${timeZone} ---`;
}

interface Progress {
  processed: number;
  total: number;
  report?: ExportProgressFn;
}

const byTime = (a: LogRowSql, b: LogRowSql): number =>
  a.time !== b.time ? (a.time < b.time ? -1 : 1) : a.id - b.id;

// Ordered by time, then id (#1283: a replayed line is stored after the JOIN it
// precedes). Each page is a finished `.all()`, so no cursor is open across the
// yield (lurker#175).
// During a merge's drain (#1307) there are two sources read past one shared
// cursor; a row the drain moves between pages is still written once.
async function* bufferLog(
  pageStmt: Statement,
  limit: number,
  sources: number[],
  header: string,
  reader: BufferReader,
  ctx: LogLineContext<ServerLogMessage>,
  progress: Progress,
): AsyncGenerator<string> {
  yield header + '\n';
  let time = '';
  let id = 0;
  for (;;) {
    const pages = timeSyncWork('log export page', () =>
      sources.map((source) => pageStmt.all(source, time, id) as LogRowSql[]),
    );
    let rows = pages[0]!;
    if (pages.length > 1) {
      // A full page may have more behind its last row; nothing past the
      // earliest such row is safe to write yet.
      let bound: LogRowSql | null = null;
      for (const page of pages) {
        const last = page.length === limit ? page[page.length - 1]! : null;
        if (last && (!bound || byTime(last, bound) < 0)) bound = last;
      }
      rows = pages.flat().toSorted(byTime);
      if (bound) rows = rows.filter((row) => byTime(row, bound) <= 0);
    }
    if (rows.length === 0) break;
    let page = '';
    for (const row of rows) {
      const line = rowLine(row, reader, ctx);
      if (line !== null) page += line + '\n';
    }
    const last = rows[rows.length - 1]!;
    time = last.time;
    id = last.id;
    progress.processed += rows.length;
    // A line arriving mid-export can take the count past the total.
    progress.report?.(progress.processed, Math.max(progress.total, progress.processed));
    if (page) yield page;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Reads off idx_messages_buf_time (buffer_id, time), whose rows come in rowid
 * order within a time, so there is no sort. Bound: buffer id, time, id.
 */
export function logPageSql(limit: number): string {
  return `SELECT id, target, time, type, nick, text, self, userhost, extra,
                 redacted_at, redacted_by, redact_reason, redacted_text
          FROM messages
          WHERE buffer_id = ? AND (time, id) > (?, ?)
          ORDER BY time ASC, id ASC LIMIT ${limit}`;
}

/**
 * A buffer that holds no line gets no file. Resolves once the archive is
 * finalized, with the number of stored lines read.
 */
export async function buildLogZip(
  db: Database,
  buffers: LogBuffer[],
  opts: LogExportOptions,
  destStream: Writable,
  onProgress?: ExportProgressFn,
): Promise<number> {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const archiveDone = new Promise<void>((resolve, reject) => {
    archive.on('error', reject);
    archive.on('warning', (err) => {
      if (err.code !== 'ENOENT') reject(err);
    });
    destStream.on('error', reject);
    destStream.on('finish', resolve);
    destStream.on('close', resolve);
  });
  archive.pipe(destStream);

  // Coerced to an integer because it is interpolated into the SQL.
  const requested = Math.floor(opts.pageSize ?? LOG_PAGE);
  const limit =
    Number.isFinite(requested) && requested >= 1 ? Math.min(requested, 100_000) : LOG_PAGE;
  const pageStmt = db.prepare(logPageSql(limit));
  const anyStmt = db.prepare(`SELECT 1 FROM messages WHERE buffer_id = ? LIMIT 1`);

  const timeZone = logTimeZone(opts.timeZone);
  const ctx = logContext(opts, timeZone);
  const names = logFileNames(buffers);
  const progress: Progress = { processed: 0, total: 0, report: onProgress };

  try {
    // Raced with archiveDone, here and below: a failed destination rejects it
    // at once, and an unawaited rejection would take the process down.
    progress.total = await Promise.race([countLogLines(db, buffers), archiveDone.then(() => 0)]);
    onProgress?.(0, progress.total);

    for (const buffer of buffers) {
      const sources = sourceIds(db, buffer.id);
      if (!sources.some((id) => anyStmt.get(id))) continue;
      const reader: BufferReader = {
        buffer,
        isDm: buffer.kind !== 'server' && !isChannelTarget(buffer.target),
        ignoreRules: opts.ignoreRules?.(buffer.networkId) ?? [],
        relayMark: (nick) => opts.relayMark?.(buffer.networkId, nick),
      };
      const header = logHeader(buffer, timeZone);
      const lines = bufferLog(pageStmt, limit, sources, header, reader, ctx, progress);
      // One entry at a time: archiver starts every appended stream at once,
      // which would read and hold every buffer's first pages together.
      const written = new Promise<void>((resolve) => archive.once('entry', () => resolve()));
      archive.append(Readable.from(lines, { encoding: 'utf8' }), { name: names.get(buffer.id)! });
      await Promise.race([written, archiveDone]);
    }

    await Promise.all([archive.finalize(), archiveDone]);
  } catch (err) {
    archive.abort();
    throw err;
  }
  onProgress?.(progress.processed, Math.max(progress.total, progress.processed));
  return progress.processed;
}

/** `what` is the buffer or network, or `all`. */
export function buildLogFilename(username: string, what: string): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const safe = (s: string, fallback: string) =>
    s
      .replace(/[^a-zA-Z0-9_#&+!.-]/g, '_')
      .replace(/^[.]+/, '_')
      .slice(0, 60) || fallback;
  return `lurker-logs-${safe(username, 'user')}-${safe(what, 'logs')}-${date}.zip`;
}
