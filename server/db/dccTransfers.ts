// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One row per DCC transfer, either way (#270). A send (#1086) has direction
// 'send' and its file in file_id; its received_bytes is what the peer confirmed.

import db from './index.js';
import { dccFileAt, keepReceivedDccFile, type DccFile } from './dccFiles.js';
import { xdccPlaceholderName, xdccTrigger } from '../../shared/xdcc.js';

// `queued`: an XDCC pack waiting its turn in the bot's queue (#1085). `requested`:
// trigger sent, acceptance armed. `pending_approval`: an unsolicited offer awaiting
// the user. A send (#1086) is `offered` until the peer connects, then `sending`.
export type DccTransferState =
  | 'queued'
  | 'requested'
  | 'pending_approval'
  | 'connecting'
  | 'receiving'
  | 'stalled'
  | 'verifying'
  | 'offered'
  | 'sending'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'cancelled';

// Non-terminal states. Cancel/reject are gated on these so a late action never
// clobbers a finished row.
export const DCC_ACTIVE_STATES: ReadonlySet<DccTransferState> = new Set([
  'queued',
  'requested',
  'pending_approval',
  'connecting',
  'receiving',
  'stalled',
  'verifying',
  'offered',
  'sending',
]);

export type DccDirection = 'recv' | 'send';

export interface DccTransferRow {
  id: number;
  user_id: number;
  /** Null once the network was deleted: the row, and its file, stay (#1125). */
  network_id: number | null;
  peer_nick: string;
  direction: DccDirection;
  filename: string;
  advertised_size: number;
  received_bytes: number;
  destination_path: string | null;
  state: DccTransferState;
  passive: number;
  token: number | null;
  /** 1 for a transfer over TLS, KVIrc's SSEND (#1157). */
  secure: number;
  peer_host: string | null;
  peer_port: number | null;
  trigger_text: string | null;
  crc_expected: string | null;
  crc_actual: string | null;
  crc_status: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  /** When the user deleted the received file from the server (#1125). */
  file_deleted_at: string | null;
  /** The kept file of a completed receive (#1133), whose path destination_path
   *  mirrors, or the file a send sends (#1086). */
  file_id: number | null;
  /** The XDCC pack number on a queue row (#1085) or a typed `xdcc send #N`. */
  pack: number | null;
  /** Place in the bot's queue: the lowest queued one goes next. */
  queue_seq: number | null;
  /** 2 on the queue's one automatic retry of a pack that failed. */
  attempt: number;
  requested_at: string | null;
  /** When the bot first answered the request (any NOTICE or PRIVMSG). From
   *  then the auto-accept has no expiry. */
  bot_acked_at: string | null;
}

export interface InsertDccTransferFields {
  network_id: number;
  peer_nick: string;
  filename: string;
  advertised_size: number;
  state: DccTransferState;
  passive?: boolean;
  token?: number | null;
  /** An SSEND: the transfer runs over TLS (#1157). */
  secure?: boolean;
  /** Persisted so a pending_approval offer can be dialed later. */
  peer_host?: string | null;
  peer_port?: number | null;
  /** The XDCC trigger sent, kept to re-request a stalled transfer. Null for an
   *  unsolicited offer. */
  trigger_text?: string | null;
  /** CRC32 parsed from the filename (e.g. `[A1B2C3D4]`), null when absent. */
  crc_expected?: string | null;
  /** The pack of a typed `xdcc send #N`: puts the row in that bot's queue (#1085). */
  pack?: number | null;
}

const insertStmt = db.prepare(`
  INSERT INTO dcc_transfers
    (user_id, network_id, peer_nick, filename, advertised_size, state,
     passive, token, secure, peer_host, peer_port, trigger_text, crc_expected,
     pack, queue_seq, requested_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

export function insertDccTransfer(userId: number, f: InsertDccTransferFields): number {
  const info = insertStmt.run(
    userId,
    f.network_id,
    f.peer_nick,
    f.filename,
    f.advertised_size,
    f.state,
    f.passive ? 1 : 0,
    f.token ?? null,
    f.secure ? 1 : 0,
    f.peer_host ?? null,
    f.peer_port ?? null,
    f.trigger_text ?? null,
    f.crc_expected ?? null,
    f.pack ?? null,
    // A typed request goes to the front of its bot's queue: it is out already.
    f.pack != null ? frontSeq(userId, f.network_id, f.peer_nick) : null,
    f.state === 'requested' && f.pack != null ? nowIso() : null,
  );
  return Number(info.lastInsertRowid);
}

export interface InsertDccSendFields {
  network_id: number;
  peer_nick: string;
  file_id: number;
  /** The name as offered on the wire. */
  filename: string;
  size: number;
  passive: boolean;
  token: number | null;
  /** An SSEND: the transfer runs over TLS (#1157). */
  secure?: boolean;
}

export function insertDccSend(userId: number, f: InsertDccSendFields): number {
  const info = db
    .prepare(
      `INSERT INTO dcc_transfers
         (user_id, network_id, peer_nick, direction, filename, advertised_size, state,
          passive, token, secure, file_id)
       VALUES (?, ?, ?, 'send', ?, ?, 'offered', ?, ?, ?, ?)`,
    )
    .run(
      userId,
      f.network_id,
      f.peer_nick,
      f.filename,
      f.size,
      f.passive ? 1 : 0,
      f.token,
      f.secure ? 1 : 0,
      f.file_id,
    );
  return Number(info.lastInsertRowid);
}

/** `offset` is non-zero when the peer asked to resume. */
export function markDccSending(id: number, offset: number): void {
  db.prepare(
    `UPDATE dcc_transfers
       SET state = 'sending', received_bytes = ?, error = NULL, updated_at = datetime('now')
     WHERE id = ?`,
  ).run(offset, Number(id));
}

export function dccFileSending(userId: number, fileId: number): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM dcc_transfers
       WHERE user_id = ? AND file_id = ? AND direction = 'send'
         AND state IN ('offered', 'sending') LIMIT 1`,
    )
    .get(userId, Number(fileId));
}

/** At boot: a send's listener and socket died with the process. */
export function failInterruptedDccSends(): number {
  return db
    .prepare(
      `UPDATE dcc_transfers
         SET state = 'failed', error = 'the server restarted', updated_at = datetime('now')
       WHERE direction = 'send' AND state IN ('offered', 'sending')`,
    )
    .run().changes;
}

/** User-scoped: a transfer is private to the account that requested it. */
export function getDccTransfer(userId: number, id: number): DccTransferRow | undefined {
  return db
    .prepare('SELECT * FROM dcc_transfers WHERE user_id = ? AND id = ?')
    .get(userId, Number(id)) as DccTransferRow | undefined;
}

/** Newest first. Every open row (active, or holding a partial) is included
 *  whatever its age, then the newest finished ones up to `limit`: a long history
 *  must not push a bot's queue, or a partial to resume, off the list. */
export function listDccTransfers(
  userId: number,
  { limit = 100 }: { limit?: number } = {},
): DccTransferRow[] {
  const lim = Math.max(1, Math.min(500, Number(limit) || 100));
  return db
    .prepare(
      `SELECT * FROM dcc_transfers WHERE user_id = ? AND (
         state IN (${ACTIVE_STATES_SQL})
         OR (destination_path IS NOT NULL AND file_id IS NULL AND received_bytes > 0)
         OR (state = 'failed' AND pack IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM dcc_transfers later
               WHERE later.user_id = dcc_transfers.user_id
                 AND later.network_id = dcc_transfers.network_id
                 AND later.peer_nick = dcc_transfers.peer_nick
                 AND later.pack = dcc_transfers.pack AND later.id > dcc_transfers.id))
       )
       UNION
       SELECT * FROM (SELECT * FROM dcc_transfers WHERE user_id = ? ORDER BY id DESC LIMIT ?)
       ORDER BY id DESC`,
    )
    .all(userId, userId, lim) as DccTransferRow[];
}

export function updateDccTransferState(
  id: number,
  state: DccTransferState,
  error: string | null = null,
): void {
  db.prepare(
    `UPDATE dcc_transfers SET state = ?, error = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(state, error, Number(id));
}

// An armed request auto-accepts only an offer within this window, so a stale arm
// cannot auto-accept a later unsolicited offer. Once the bot has answered (#1085)
// the window no longer applies: the bot's own queue can take hours.
export const DCC_ARM_TTL_MINUTES = 120;

/** Matches an inbound DCC SEND offer to a trigger the user sent. peer_nick
 *  collates NOCASE. Oldest first: a bot sends in the order it was asked. */
export function findArmedRequest(
  userId: number,
  networkId: number,
  peerNick: string,
): DccTransferRow | undefined {
  return db
    .prepare(
      `SELECT * FROM dcc_transfers
       WHERE user_id = ? AND network_id = ? AND peer_nick = ? AND state = 'requested'
         AND (bot_acked_at IS NOT NULL
              OR julianday(COALESCE(requested_at, created_at))
                 >= julianday('now', '-${DCC_ARM_TTL_MINUTES} minutes'))
       ORDER BY COALESCE(requested_at, created_at), id LIMIT 1`,
    )
    .get(userId, networkId, peerNick) as DccTransferRow | undefined;
}

// One XDCC queue per (account, network, bot) (#1085). The connection's pump sends
// the lowest queued pack for a bot once nothing of that bot's is out.

// States in which a bot is busy with a request: asked, or sending.
const XDCC_OUT_STATES = ['requested', 'connecting', 'receiving', 'verifying'];
const XDCC_OUT_SQL = XDCC_OUT_STATES.map((s) => `'${s}'`).join(',');
const ACTIVE_STATES_SQL = [...DCC_ACTIVE_STATES].map((s) => `'${s}'`).join(',');

function nowIso(): string {
  return new Date().toISOString();
}

function queueSeqBounds(
  userId: number,
  networkId: number,
  bot: string,
): { lo: number | null; hi: number | null } {
  return db
    .prepare(
      `SELECT MIN(queue_seq) AS lo, MAX(queue_seq) AS hi FROM dcc_transfers
       WHERE user_id = ? AND network_id = ? AND peer_nick = ? AND queue_seq IS NOT NULL
         AND state IN (${ACTIVE_STATES_SQL})`,
    )
    .get(userId, networkId, bot) as { lo: number | null; hi: number | null };
}

function frontSeq(userId: number, networkId: number, bot: string): number {
  const { lo } = queueSeqBounds(userId, networkId, bot);
  return lo == null ? 0 : lo - 1;
}

function packsInQueue(userId: number, networkId: number, bot: string): Set<number> {
  const rows = db
    .prepare(
      `SELECT pack FROM dcc_transfers
       WHERE user_id = ? AND network_id = ? AND peer_nick = ? AND pack IS NOT NULL
         AND state IN ('queued', ${XDCC_OUT_SQL})`,
    )
    .all(userId, networkId, bot) as { pack: number }[];
  return new Set(rows.map((r) => r.pack));
}

/** Queues at the back in the order given (or the front, for a manual retry),
 *  skipping packs already waiting or out. Returns the new rows' ids. */
export function enqueueXdccPacks(
  userId: number,
  networkId: number,
  bot: string,
  packs: readonly number[],
  opts: { front?: boolean; attempt?: number } = {},
): number[] {
  const run = db.transaction((): number[] => {
    const have = packsInQueue(userId, networkId, bot);
    const fresh = packs.filter((p, i) => !have.has(p) && packs.indexOf(p) === i);
    if (fresh.length === 0) return [];
    const { lo, hi } = queueSeqBounds(userId, networkId, bot);
    let seq = opts.front ? (lo ?? 0) - fresh.length : (hi ?? -1) + 1;
    const insert = db.prepare(
      `INSERT INTO dcc_transfers
         (user_id, network_id, peer_nick, filename, advertised_size, state, trigger_text,
          pack, queue_seq, attempt)
       VALUES (?, ?, ?, ?, 0, 'queued', ?, ?, ?, ?)`,
    );
    const ids: number[] = [];
    for (const pack of fresh) {
      const info = insert.run(
        userId,
        networkId,
        bot,
        xdccPlaceholderName(pack),
        xdccTrigger(pack),
        pack,
        seq++,
        opts.attempt ?? 1,
      );
      ids.push(Number(info.lastInsertRowid));
    }
    return ids;
  });
  return run.immediate();
}

/** For each bot of the network's with nothing out, its next queued pack. */
export function nextXdccRequests(userId: number, networkId: number): DccTransferRow[] {
  return db
    .prepare(
      `SELECT * FROM dcc_transfers q
       WHERE q.user_id = ? AND q.network_id = ? AND q.state = 'queued'
         AND q.queue_seq = (
           SELECT MIN(queue_seq) FROM dcc_transfers
           WHERE user_id = q.user_id AND network_id = q.network_id AND peer_nick = q.peer_nick
             AND state = 'queued')
         AND NOT EXISTS (
           SELECT 1 FROM dcc_transfers o
           WHERE o.user_id = q.user_id AND o.network_id = q.network_id
             AND o.peer_nick = q.peer_nick AND o.state IN (${XDCC_OUT_SQL})
             -- A request from before the queue (no pack) has no clock on it
             -- and would hold the bot forever.
             AND (o.state != 'requested' OR o.pack IS NOT NULL))
       ORDER BY q.id`,
    )
    .all(userId, networkId) as DccTransferRow[];
}

export function markXdccRequested(id: number): void {
  db.prepare(
    `UPDATE dcc_transfers
       SET state = 'requested', requested_at = ?, bot_acked_at = NULL, error = NULL,
           updated_at = datetime('now')
     WHERE id = ? AND state = 'queued'`,
  ).run(nowIso(), Number(id));
}

/** The bot answered: these requests' auto-accept no longer expires. Returns
 *  the rows it stamped. */
export function ackXdccRequests(userId: number, ids: readonly number[]): number[] {
  return (
    db
      .prepare(
        `UPDATE dcc_transfers SET bot_acked_at = ?, updated_at = datetime('now')
         WHERE user_id = ? AND state = 'requested' AND bot_acked_at IS NULL
           AND id IN (SELECT value FROM json_each(?))
         RETURNING id`,
      )
      .all(nowIso(), userId, JSON.stringify(ids)) as { id: number }[]
  ).map((r) => r.id);
}

/** On disconnect: a bot forgets a request when the client leaves, so each pack
 *  still `requested` waits again. Returns the rows it moved. */
export function requeueXdccRequests(userId: number, networkId: number): number[] {
  return (
    db
      .prepare(
        `UPDATE dcc_transfers
           SET state = 'queued', requested_at = NULL, bot_acked_at = NULL,
               updated_at = datetime('now')
         WHERE user_id = ? AND network_id = ? AND state = 'requested' AND pack IS NOT NULL
         RETURNING id`,
      )
      .all(userId, networkId) as { id: number }[]
  ).map((r) => r.id);
}

/** Null when there is no pack to retry, or it is already waiting or out. */
export function requeueXdccPack(
  row: Pick<DccTransferRow, 'user_id' | 'network_id' | 'peer_nick' | 'pack'>,
  opts: { front: boolean; attempt: number },
): number | null {
  if (row.pack == null || row.network_id == null) return null;
  const [id] = enqueueXdccPacks(row.user_id, row.network_id, row.peer_nick, [row.pack], opts);
  return id ?? null;
}

/** `packs` null takes all. Queued rows are deleted; rows of the same packs
 *  already out are returned for the caller to cancel. */
export function removeXdccPacks(
  userId: number,
  networkId: number,
  bot: string,
  packs: readonly number[] | null,
): { deleted: number[]; out: DccTransferRow[] } {
  const run = db.transaction(() => {
    const json = JSON.stringify(packs ?? []);
    const all = packs === null ? 1 : 0;
    const deleted = (
      db
        .prepare(
          `DELETE FROM dcc_transfers
           WHERE user_id = ? AND network_id = ? AND peer_nick = ? AND state = 'queued'
             AND (? = 1 OR pack IN (SELECT value FROM json_each(?)))
           RETURNING id`,
        )
        .all(userId, networkId, bot, all, json) as { id: number }[]
    ).map((r) => r.id);
    const out = db
      .prepare(
        `SELECT * FROM dcc_transfers
         WHERE user_id = ? AND network_id = ? AND peer_nick = ? AND pack IS NOT NULL
           AND state IN (${XDCC_OUT_SQL})
           AND (? = 1 OR pack IN (SELECT value FROM json_each(?)))`,
      )
      .all(userId, networkId, bot, all, json) as DccTransferRow[];
    return { deleted, out };
  });
  return run.immediate();
}

/** False when it isn't queued. */
export function deleteQueuedXdcc(userId: number, id: number): boolean {
  return (
    db
      .prepare(`DELETE FROM dcc_transfers WHERE user_id = ? AND id = ? AND state = 'queued'`)
      .run(userId, Number(id)).changes > 0
  );
}

/** On network deletion: a request out is dropped with the connection, so it
 *  goes too. Returns the ids. */
export function dropXdccQueue(userId: number, networkId: number): number[] {
  return (
    db
      .prepare(
        `DELETE FROM dcc_transfers
         WHERE user_id = ? AND network_id = ? AND pack IS NOT NULL
           AND state IN ('queued', 'requested')
         RETURNING id`,
      )
      .all(userId, networkId) as { id: number }[]
  ).map((r) => r.id);
}

/** Bot by bot in queue order, rows out first: what `/xdcc queue` prints. */
export function listXdccQueue(userId: number, networkId: number): DccTransferRow[] {
  return db
    .prepare(
      `SELECT * FROM dcc_transfers
       WHERE user_id = ? AND network_id = ? AND pack IS NOT NULL
         AND state IN ('queued', ${XDCC_OUT_SQL})
       ORDER BY peer_nick COLLATE NOCASE, state = 'queued', queue_seq, id`,
    )
    .all(userId, networkId) as DccTransferRow[];
}

export function xdccQueueOpen(userId: number, networkId: number, bot: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM dcc_transfers
       WHERE user_id = ? AND network_id = ? AND peer_nick = ? AND pack IS NOT NULL
         AND state IN ('queued', ${XDCC_OUT_SQL}) LIMIT 1`,
    )
    .get(userId, networkId, bot);
}

/** At boot. A receive in flight failed with its socket: its partial stays to
 *  resume and its pack requeues at the front, keeping its attempt. So does a
 *  request out, unless the engine kept the IRC socket (`requestsSurvive`). */
export function settleInterruptedDccReceives({
  requestsSurvive = false,
}: { requestsSurvive?: boolean } = {}): { failed: number; requeued: number } {
  const run = db.transaction(() => {
    const broken = db
      .prepare(
        `UPDATE dcc_transfers
           SET state = 'failed', error = 'the server restarted', updated_at = datetime('now')
         WHERE direction = 'recv' AND state IN ('connecting', 'receiving', 'verifying', 'stalled')
         RETURNING user_id, network_id, peer_nick, pack, attempt`,
      )
      .all() as Pick<DccTransferRow, 'user_id' | 'network_id' | 'peer_nick' | 'pack' | 'attempt'>[];
    let requeued = requestsSurvive
      ? 0
      : db
          .prepare(
            `UPDATE dcc_transfers
               SET state = 'queued', requested_at = NULL, bot_acked_at = NULL,
                   updated_at = datetime('now')
             WHERE state = 'requested' AND pack IS NOT NULL AND network_id IS NOT NULL`,
          )
          .run().changes;
    for (const r of broken) {
      if (requeueXdccPack(r, { front: true, attempt: r.attempt })) requeued++;
    }
    return { failed: broken.length, requeued };
  });
  return run.immediate();
}

/** Resume is gated on an incomplete row, not a same-named file on disk, so an
 *  unrelated leftover can't get a bot's bytes appended. 'receiving' is a resume
 *  awaiting the bot's ACCEPT; the caller skips one being written now (#1127). */
export function findResumableTransfer(
  userId: number,
  networkId: number,
  filename: string,
): DccTransferRow | undefined {
  return db
    .prepare(
      `SELECT * FROM dcc_transfers
       WHERE user_id = ? AND network_id = ? AND filename = ? AND destination_path IS NOT NULL
         AND state IN ('failed', 'stalled', 'receiving')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(userId, networkId, filename) as DccTransferRow | undefined;
}

export interface DccReceivingFields {
  /** The real filename from the offer (the `requested` row held a placeholder). */
  filename: string;
  advertised_size: number;
  destination_path: string;
  passive?: boolean;
  token?: number | null;
  /** An SSEND: the transfer runs over TLS (#1157). */
  secure?: boolean;
  /** CRC32 parsed from the offer filename (e.g. `[A1B2C3D4]`), null when absent. */
  crc_expected?: string | null;
  /** Bytes already on disk when resuming. */
  received_bytes?: number;
}

/** A path belongs to one row (#1125): a resume taking an earlier row's partial
 *  releases it from every other row, so the file counts against the storage
 *  limit once. Returns the ids of the rows that let go. */
export function markDccReceiving(id: number, f: DccReceivingFields): number[] {
  const others = db
    .prepare(
      `SELECT id FROM dcc_transfers
       WHERE destination_path = ? AND id != ?
         AND user_id = (SELECT user_id FROM dcc_transfers WHERE id = ?)`,
    )
    .all(f.destination_path, Number(id), Number(id)) as { id: number }[];
  for (const o of others) {
    db.prepare('UPDATE dcc_transfers SET destination_path = NULL WHERE id = ?').run(o.id);
  }
  db.prepare(
    `UPDATE dcc_transfers
       SET state = 'receiving', filename = ?, advertised_size = ?, destination_path = ?,
           passive = ?, token = ?, secure = ?, crc_expected = ?, received_bytes = ?, error = NULL,
           updated_at = datetime('now')
     WHERE id = ?`,
  ).run(
    f.filename,
    f.advertised_size,
    f.destination_path,
    f.passive ? 1 : 0,
    f.token ?? null,
    f.secure ? 1 : 0,
    f.crc_expected ?? null,
    f.received_bytes ?? 0,
    Number(id),
  );
  return others.map((o) => o.id);
}

/** Callers throttle this (never per chunk): the SQLite connection is shared. */
export function updateDccReceivedBytes(
  userId: number,
  id: number,
  received: number,
): DccTransferRow | undefined {
  return db
    .prepare(
      `UPDATE dcc_transfers SET received_bytes = ?, updated_at = datetime('now')
       WHERE user_id = ? AND id = ?
       RETURNING *`,
    )
    .get(received, userId, Number(id)) as DccTransferRow | undefined;
}

/** `received` is the final count: the throttled checkpoint may be stale. */
export function markDccFailed(id: number, received: number, error: string): void {
  db.prepare(
    `UPDATE dcc_transfers
       SET state = 'failed', received_bytes = ?, error = ?, updated_at = datetime('now')
     WHERE id = ?`,
  ).run(received, error, Number(id));
}

/** 'absent': the filename carried no CRC, so size is the only integrity signal.
 *  'unverified': a resume, so the full file's CRC wasn't recomputed. */
export type DccCrcStatus = 'ok' | 'mismatch' | 'absent' | 'unverified';

/** Also keeps the file (#1133). Returns it, or null when there was none to keep. */
export function markDccCompleted(
  id: number,
  received: number,
  crcActual: string | null = null,
  crcStatus: DccCrcStatus | null = null,
): DccFile | null {
  const complete = db.transaction((): DccFile | null => {
    db.prepare(
      `UPDATE dcc_transfers
         SET state = 'completed', received_bytes = ?, crc_actual = ?, crc_status = ?, error = NULL,
             completed_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ?`,
    ).run(received, crcActual, crcStatus, Number(id));
    const row = db
      .prepare(
        'SELECT user_id, destination_path, filename, file_id FROM dcc_transfers WHERE id = ?',
      )
      .get(Number(id)) as
      | {
          user_id: number;
          destination_path: string | null;
          filename: string;
          file_id: number | null;
        }
      | undefined;
    if (!row?.destination_path || row.file_id != null) return null;
    return keepReceivedDccFile(row.user_id, Number(id), {
      path: row.destination_path,
      name: row.filename,
      size: received,
    });
  });
  return complete();
}

// An upload to send idle this long stops counting against the limit; the sweep
// removes it after a day. A client retries a failed chunk for about a minute.
const DCC_UPLOAD_STALE_MINUTES = 60;

/** Bytes that live uploads to send will still put in the DCC folder. A null
 *  `userId` sums every account, for the free-disk check. */
export function pendingDccUploadBytes(userId: number | null = null): number {
  return (
    db
      .prepare(
        `SELECT COALESCE(SUM(size), 0) AS n FROM upload_sessions
         WHERE purpose = 'dcc-send' AND state != 'done' AND (? IS NULL OR user_id = ?)
           AND updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${DCC_UPLOAD_STALE_MINUTES} minutes')`,
      )
      .get(userId, userId) as { n: number }
  ).n;
}

export function dccUploadIsStale(updatedAt: string): boolean {
  return Date.parse(updatedAt) < Date.now() - DCC_UPLOAD_STALE_MINUTES * 60_000;
}

/** `stored` is what is on disk: kept files (#1133) and unfinished transfers'
 *  partials (#1125). `committed` counts a transfer in flight, and a live upload to
 *  send (#1086), at full size. `exclude` drops transfers the caller accounts for. */
export function dccUsageBytes(
  userId: number,
  exclude: number[] = [],
): { stored: number; committed: number } {
  const files = (
    db
      .prepare('SELECT COALESCE(SUM(size), 0) AS n FROM dcc_files WHERE user_id = ?')
      .get(userId) as { n: number }
  ).n;
  const partials = db
    .prepare(
      `SELECT COALESCE(SUM(received_bytes), 0) AS stored,
              COALESCE(SUM(CASE WHEN state IN ('connecting', 'receiving', 'stalled', 'verifying')
                                THEN MAX(advertised_size, received_bytes)
                                ELSE received_bytes END), 0) AS committed
       FROM dcc_transfers
       WHERE user_id = ? AND destination_path IS NOT NULL AND file_id IS NULL
         AND id NOT IN (SELECT value FROM json_each(?))`,
    )
    .get(userId, JSON.stringify(exclude)) as { stored: number; committed: number };
  const uploading = pendingDccUploadBytes(userId);
  return {
    stored: files + partials.stored,
    committed: files + partials.committed + uploading,
  };
}

/** Per-user `stored`, as dccUsageBytes counts it. Users with none are absent. */
export function listDccStoredBytes(): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT user_id, SUM(n) AS stored FROM (
         SELECT user_id, size AS n FROM dcc_files
         UNION ALL
         SELECT user_id, received_bytes AS n FROM dcc_transfers
         WHERE destination_path IS NOT NULL AND file_id IS NULL
       ) GROUP BY user_id`,
    )
    .all() as { user_id: number; stored: number }[];
  return new Map(rows.map((r) => [r.user_id, r.stored]));
}

/** The row stays as history, with no path to serve, resume or count. */
export function markDccFileDeleted(id: number): void {
  db.prepare(
    `UPDATE dcc_transfers
       SET destination_path = NULL, file_deleted_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ?`,
  ).run(Number(id));
}

/** `received` is the bytes actually written (#1125): checkpoints lag the
 *  partial on disk. Null keeps the row's count. */
export function markDccCancelled(id: number, received: number | null): void {
  db.prepare(
    `UPDATE dcc_transfers
       SET state = 'cancelled', received_bytes = COALESCE(?, received_bytes),
           updated_at = datetime('now')
     WHERE id = ?`,
  ).run(received, Number(id));
}

export function dccPathClaimed(userId: number, destPath: string): boolean {
  return (
    !!db
      .prepare('SELECT 1 FROM dcc_transfers WHERE user_id = ? AND destination_path = ? LIMIT 1')
      .get(userId, destPath) || dccFileAt(userId, destPath)
  );
}

/** The received file stays (#1133). A partial the row still owns is the
 *  caller's to remove first. */
export function clearDccTransfer(userId: number, id: number): void {
  db.prepare('DELETE FROM dcc_transfers WHERE user_id = ? AND id = ?').run(userId, Number(id));
}

/** A path with nothing received is only a reservation: the peer never
 *  connected (#1133). */
export function holdsDccPartial(
  t: Pick<DccTransferRow, 'destination_path' | 'file_id' | 'received_bytes'>,
): boolean {
  return !!t.destination_path && t.file_id == null && t.received_bytes > 0;
}

export interface ClearedDccTransfer {
  id: number;
  file_id: number | null;
  destination_path: string | null;
}

/** Keeps the files (#1133). A row still holding a partial stays: only the user
 *  deletes bytes on disk. Returns each cleared row's kept file and reserved
 *  path, for the caller to remove. */
export function clearFinishedDccTransfers(userId: number): ClearedDccTransfer[] {
  return db
    .prepare(
      `DELETE FROM dcc_transfers
       WHERE user_id = ? AND state IN ('completed', 'failed', 'rejected', 'cancelled')
         AND NOT (destination_path IS NOT NULL AND file_id IS NULL AND received_bytes > 0)
       RETURNING id, file_id, destination_path`,
    )
    .all(userId) as ClearedDccTransfer[];
}
