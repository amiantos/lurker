// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Chat logs as plain text (#1335): one buffer, one network, or every network,
// written as a zip with a folder per network and a `.txt` per buffer. For
// reading, where the .lurk archive (exportService) is for moving an account —
// so it carries no settings and no passwords, only what was said.
//
// Every stored line is a line of the log, in the words the message list uses
// (shared/logLine, which the list's own copy-as-log writes with). Left out:
// lines from someone ignored, and a deleted line's text.
//
// Like exportService this takes the connection to read from, and reads a
// buffer in keyset pages with a yield between them: no cursor is ever open
// across a write (lurker#175).

import type { Writable } from 'stream';
import { Readable } from 'stream';
import type { Database, Statement } from 'better-sqlite3';
import { ZipArchive } from 'archiver';
import {
  eventMark,
  messageLogLine,
  type LogLineContext,
  type LogMessage,
} from '../../shared/logLine.js';
import type { ModeChange } from '../../shared/modes.js';
import type { Redaction } from '../../shared/redaction.js';
import { parseUserHost } from '../../shared/userhost.js';
import { isValidTimeZone, wallClockReader } from '../utils/timeZone.js';
import type { ExportProgressFn } from './exportService.js';

/** What a log export covers. Ids are checked against the user by listLogBuffers. */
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
  // The user's system.timezone; anything that isn't a zone means the server's.
  timeZone?: unknown;
  // chat.show_event_host and chat.show_join_account: a log line carries the
  // ` (user@host)` and ` [account]` the list would.
  showEventHost?: boolean;
  showJoinAccount?: boolean;
  // Rows per page. Injectable so a test spans pages on a handful of rows (#820).
  pageSize?: number;
}

const LOG_PAGE = 2000;

/**
 * The buffers `scope` names that belong to `userId`, in the order they are
 * written. A buffer or network that isn't the user's comes back as nothing.
 * Closed buffers are included: their history is still held. Not the system
 * buffer (it has no network, and is the app's log, not chat), and not a row a
 * merge is draining (#1307): its lines are written under the buffer they are
 * moving to.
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

// A buffer's own id, after the ids of the rows still draining into it (#1307):
// those hold its older history, so they are written first.
function sourceIds(db: Database, bufferId: number): number[] {
  const draining = db
    .prepare(`SELECT id FROM buffers WHERE merged_into = ? ORDER BY id`)
    .all(bufferId) as Array<{ id: number }>;
  return [...draining.map((r) => r.id), bufferId];
}

/** How many lines an export of `buffers` will write (the progress denominator). */
export function countLogLines(db: Database, buffers: LogBuffer[]): number {
  const stmt = db.prepare(
    `SELECT COUNT(*) AS n FROM messages WHERE buffer_id = ? AND from_ignored = 0`,
  );
  let total = 0;
  for (const b of buffers) {
    for (const id of sourceIds(db, b.id)) total += (stmt.get(id) as { n: number }).n;
  }
  return total;
}

// ---- file names -----------------------------------------------------------

// A name as one path segment every filesystem takes: a channel name may hold
// `/`, `:` or `*`, and Windows refuses a trailing dot or space.
function safeSegment(name: string): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .slice(0, 100)
    .replace(/[. ]+$/, '');
  return cleaned || '_';
}

// `wanted`, or `wanted (2)`, `wanted (3)`… when a name that differs only in
// case (or only in the characters safeSegment replaced) was already taken.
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

/** What a buffer is called to its reader: `#lurker`, or `server` for the server buffer. */
export function logBufferLabel(b: LogBuffer): string {
  return b.kind === 'server' ? 'server' : b.target;
}

// ---- lines ----------------------------------------------------------------

interface LogRowSql {
  id: number;
  target: string;
  time: string;
  type: string;
  nick: string | null;
  text: string | null;
  userhost: string | null;
  extra: string | null;
  redacted_at: string | null;
  redacted_by: string | null;
  redact_reason: string | null;
}

interface ServerLogMessage extends LogMessage {
  userhost: string | null;
  account?: string;
  newIdent?: string;
  newHost?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

// A row as the line the list would draw. Only the keys a log line reads are
// taken out of `extra`, each by name: it is JSON built from what a network
// sent, and nothing in it may stand in for a column (a deletion least of all).
function rowToLogMessage(row: LogRowSql): ServerLogMessage {
  let extra: Record<string, unknown> = {};
  if (row.extra) {
    try {
      const parsed: unknown = JSON.parse(row.extra);
      if (parsed && typeof parsed === 'object') extra = parsed as Record<string, unknown>;
    } catch (_) {
      /* ignore malformed, as rowToEvent does */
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
  // The words a deleted line had are kept on the row (#1593) and stay there.
  if (row.redacted_at) {
    const redaction: Redaction = { by: row.redacted_by ?? '', time: row.redacted_at };
    if (row.redact_reason) redaction.reason = row.redact_reason;
    m.redaction = redaction;
  }
  return m;
}

/** The zone a log's times are written in: the user's when it is one, else the server's. */
export function logTimeZone(timeZone: unknown): string {
  return isValidTimeZone(timeZone) ? timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// `2026-12-09 12:04:05` in `timeZone`. A log isn't split by day, so every line
// carries its date. Lines arrive in bursts within a second, so the last answer
// is kept.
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
    // Rank is the member list's, as it is now: not something a stored line knows.
    nickPrefix: () => '',
    // Both halves or nothing, as in the list (eventHostSuffix).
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
  };
}

/** The first line of a buffer's file: what it is a log of, and the zone its times are in. */
export function logHeader(buffer: LogBuffer, timeZone: string): string {
  return `--- ${logBufferLabel(buffer)} on ${buffer.networkName}, times in ${timeZone} ---`;
}

interface Progress {
  processed: number;
  total: number;
  report?: ExportProgressFn;
}

// One buffer's file, a page of lines at a time. Each page is a discrete
// `.all()` that has finished before the yield, as exportService's is.
async function* bufferLog(
  pageStmt: Statement,
  sources: number[],
  header: string,
  ctx: LogLineContext<ServerLogMessage>,
  progress: Progress,
): AsyncGenerator<string> {
  yield header + '\n';
  for (const source of sources) {
    let lastId = 0;
    for (;;) {
      const rows = pageStmt.all(source, lastId) as LogRowSql[];
      if (rows.length === 0) break;
      let page = '';
      for (const row of rows) page += messageLogLine(rowToLogMessage(row), ctx) + '\n';
      lastId = rows[rows.length - 1]!.id;
      progress.processed += rows.length;
      // A line arriving mid-export can take the count past the one taken up
      // front; the denominator follows rather than trail the numerator.
      progress.report?.(progress.processed, Math.max(progress.total, progress.processed));
      yield page;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

/**
 * Write the logs of `buffers` to `destStream` as a zip. A buffer with no line
 * to write gets no file. Resolves once the archive is finalized, with the
 * number of lines written.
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

  // Coerced like exportService's page size: it is interpolated into the SQL.
  const requested = Math.floor(opts.pageSize ?? LOG_PAGE);
  const limit =
    Number.isFinite(requested) && requested >= 1 ? Math.min(requested, 100_000) : LOG_PAGE;
  const pageStmt = db.prepare(
    `SELECT id, target, time, type, nick, text, userhost, extra,
            redacted_at, redacted_by, redact_reason
     FROM messages
     WHERE buffer_id = ? AND id > ? AND from_ignored = 0
     ORDER BY id ASC LIMIT ${limit}`,
  );
  const anyStmt = db.prepare(
    `SELECT 1 FROM messages WHERE buffer_id = ? AND from_ignored = 0 LIMIT 1`,
  );

  const timeZone = logTimeZone(opts.timeZone);
  const ctx = logContext(opts, timeZone);
  const names = logFileNames(buffers);
  const progress: Progress = {
    processed: 0,
    total: countLogLines(db, buffers),
    report: onProgress,
  };

  for (const buffer of buffers) {
    const sources = sourceIds(db, buffer.id);
    if (!sources.some((id) => anyStmt.get(id))) continue;
    const lines = bufferLog(pageStmt, sources, logHeader(buffer, timeZone), ctx, progress);
    archive.append(Readable.from(lines, { encoding: 'utf8' }), { name: names.get(buffer.id)! });
  }

  await archive.finalize();
  await archiveDone;
  onProgress?.(progress.processed, Math.max(progress.total, progress.processed));
  return progress.processed;
}

/** `lurker-logs-<user>-<what>-<yyyymmdd>.zip`. `what` is the buffer or network, or `all`. */
export function buildLogFilename(username: string, what: string): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const safe = (s: string, fallback: string) =>
    s
      .replace(/[^a-zA-Z0-9_#&+!.-]/g, '_')
      .replace(/^[.]+/, '_')
      .slice(0, 60) || fallback;
  return `lurker-logs-${safe(username, 'user')}-${safe(what, 'logs')}-${date}.zip`;
}
