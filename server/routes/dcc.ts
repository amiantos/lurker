// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// DCC API (#270): transfers, kept files, sends and DCC CHAT. Live updates
// arrive over the WS as `dcc-transfer` frames.

import fs from 'fs';
import path from 'path';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import { requireAuth } from '../middleware/auth.js';
import ircManager from '../services/irc/ircManager.js';
import {
  dccActiveListenAvailable,
  dccAllowPrivateHosts,
  dccChatEnabledForUser,
  dccMasterEnabled,
  dccReceiveEnabledForUser,
  dccSendEnabledForUser,
  dccMaxFileBytes,
} from '../services/dcc/dccConfig.js';
import { resolveDccDestination, sanitizeDccFilename } from '../services/dcc/dccPaths.js';
import { hasFreeSpaceFor } from '../utils/diskSpace.js';
import { fanOutToUser } from '../services/ws/wsHub.js';
import {
  DCC_ACTIVE_STATES,
  clearDccTransfer,
  clearFinishedDccTransfers,
  dccFileSending,
  dccPathClaimed,
  dccUsageBytes,
  holdsDccPartial,
  type ClearedDccTransfer,
  getDccTransfer,
  listDccTransfers,
  markDccFileDeleted,
} from '../db/dccTransfers.js';
import { getDccStorageLimit } from '../db/dccStorageLimits.js';
import {
  forgetDccFile,
  getDccFile,
  getDccFileRow,
  keepUploadedDccFile,
  listDccFiles,
  type DccFileRow,
} from '../db/dccFiles.js';
import { getNetwork } from '../db/networks.js';
import { findUserById } from '../db/users.js';
import type { UploadSessionResult, UploadSessionRow } from '../db/uploadSessions.js';
import { isChannelTarget, isSinglePeerTarget } from '../../shared/channels.js';
import { XDCC_MAX_PACKS } from '../../shared/xdcc.js';

const router = Router();
router.use(requireAuth);

/**
 * Mounted ahead of the gate below so Settings can say "not turned on for your
 * account" instead of reading a 403 (#1080).
 */
router.get('/config', (req: Request, res: Response) => {
  const chat = dccChatEnabledForUser(req.user!.id);
  const receive = dccReceiveEnabledForUser(req.user!.id);
  const send = dccSendEnabledForUser(req.user!.id);
  if (!receive && !send) {
    res.json({ chat, receive, send });
    return;
  }
  res.json({
    chat,
    receive,
    send,
    // 0 means no cap. Applies to a file uploaded to send too (#1086).
    maxFileBytes: dccMaxFileBytes(),
    allowPrivateHosts: dccAllowPrivateHosts(),
    // Without a public address and a port range, a file send goes passive (#1154).
    canListen: dccActiveListenAvailable(),
    // limitBytes is null for no limit (#1125).
    usedBytes: dccUsageBytes(req.user!.id).stored,
    limitBytes: getDccStorageLimit(req.user!.id),
  });
});

// Two-tier gate (#1080): the instance switch guards everything here; per-user
// grants guard only the routes that start something (needs()). Reading,
// downloading and stopping stay open whatever the grants.
router.use((_req: Request, res: Response, next) => {
  if (!dccMasterEnabled()) {
    res.status(403).json({ error: 'DCC is not enabled on this server' });
    return;
  }
  next();
});

function needs(grant: (userId: number) => boolean, what: string): RequestHandler {
  return (req, res, next) => {
    if (!grant(req.user!.id)) {
      res.status(403).json({ error: `DCC ${what} is not enabled for this account` });
      return;
    }
    next();
  };
}
const needsReceive = needs(dccReceiveEnabledForUser, 'receiving');
const needsChat = needs(dccChatEnabledForUser, 'chat');
const needsSend = needs(dccSendEnabledForUser, 'sending');

// A non-numeric :id would reach better-sqlite3 as NaN, which throws.
function rowId(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.get('/', (req: Request, res: Response) => {
  const limit = req.query.limit ? Number(req.query.limit) : 100;
  res.json({ transfers: listDccTransfers(req.user!.id, { limit }) });
});

function gone(res: Response): void {
  res.status(410).json({ error: 'file is no longer on the server' });
}

/**
 * `size` is the expected size: a file removed by hand, or a path a newer file
 * took since, is answered 410.
 */
function sendDccFile(
  res: Response,
  next: NextFunction,
  filePath: string | null,
  size: number,
  name: string,
): void {
  const stat = filePath ? fs.statSync(filePath, { throwIfNoEntry: false }) : undefined;
  if (!filePath || !stat?.isFile() || stat.size !== size) {
    gone(res);
    return;
  }
  // The peer chose the filename and its extension. Attachment plus octet-stream
  // keeps it from rendering on this origin; nosniff and the sandbox back that up.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  // dotfiles 'allow': with no root, send checks every path component, so a
  // LURKER_DCC_DIR under a dot-directory (~/.lurker/dcc) would 404 every file.
  res.download(
    filePath,
    sanitizeDccFilename(name),
    {
      dotfiles: 'allow',
      headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' },
    },
    (err) => {
      if (!err) return;
      // A read that failed partway leaves the response open, and the browser would
      // wait forever for the rest of the advertised length.
      if (res.headersSent) {
        res.destroy();
        return;
      }
      // send's 4xx are the client's: 416 for an unsatisfiable Range, 412 for a stale
      // If-Match. Its 404 is the file going between the stat and the open.
      const status = (err as { status?: number }).status;
      if (status === 404) gone(res);
      else if (status !== undefined && status >= 400 && status < 500) res.status(status).end();
      else next(err);
    },
  );
}

function sending(res: Response): void {
  res.status(409).json({ error: 'the file is being sent; cancel its sends first' });
}

/** The transfers that pointed at the file stay as history, marked deleted (#1133). */
function deleteDccFile(userId: number, file: DccFileRow): void {
  fs.rmSync(file.path, { force: true });
  const touched = forgetDccFile(userId, file.id);
  for (const id of touched) {
    fanOutToUser(userId, { kind: 'dcc-transfer', transfer: getDccTransfer(userId, id) });
  }
  fanOutToUser(userId, { kind: 'dcc-file-deleted', id: file.id });
}

router.get('/:id/file', (req: Request, res: Response, next: NextFunction) => {
  const id = rowId(req);
  const t = id == null ? undefined : getDccTransfer(req.user!.id, id);
  if (!t) {
    res.status(404).json({ error: 'transfer not found' });
    return;
  }
  if (t.state !== 'completed') {
    res.status(409).json({ error: 'transfer is not complete', state: t.state });
    return;
  }
  const file = t.file_id == null ? undefined : getDccFileRow(req.user!.id, t.file_id);
  if (!file) {
    gone(res);
    return;
  }
  sendDccFile(res, next, file.path, file.size, t.filename);
});

/**
 * Needs no grant (#1125). A completed transfer's file is deleted as a kept
 * file (#1133); an unfinished transfer's partial goes with it.
 */
router.delete('/:id/file', (req: Request, res: Response) => {
  const id = rowId(req);
  const t = id == null ? undefined : getDccTransfer(req.user!.id, id);
  if (!t) {
    res.status(404).json({ error: 'transfer not found' });
    return;
  }
  if (DCC_ACTIVE_STATES.has(t.state)) {
    res.status(409).json({ error: 'cancel the transfer before deleting its file' });
    return;
  }
  // A send's file may have gone to others too; it is deleted under Files.
  if (t.direction === 'send') {
    res.status(409).json({ error: 'a sent file is deleted from your files' });
    return;
  }
  const file = t.file_id == null ? undefined : getDccFileRow(req.user!.id, t.file_id);
  if (file) {
    if (dccFileSending(req.user!.id, file.id)) {
      sending(res);
      return;
    }
    deleteDccFile(req.user!.id, file);
    res.json({ transfer: getDccTransfer(req.user!.id, t.id) });
    return;
  }
  if (!t.destination_path) {
    // Already deleted, or nothing was ever written.
    res.status(404).json({ error: 'no file to delete' });
    return;
  }
  // Only one row owns a path (markDccReceiving releases it from the rest), so
  // this partial is this row's.
  fs.rmSync(t.destination_path, { force: true });
  markDccFileDeleted(t.id);
  const transfer = getDccTransfer(req.user!.id, t.id);
  fanOutToUser(req.user!.id, { kind: 'dcc-transfer', transfer });
  res.json({ transfer });
});

/** Removes what the cleared transfers held on disk that was not a kept file.
 *  The files they received are fanned out again because they no longer name a
 *  transfer. */
function afterCleared(userId: number, cleared: ClearedDccTransfer[]): void {
  for (const t of cleared) {
    if (t.destination_path && t.file_id == null) fs.rmSync(t.destination_path, { force: true });
  }
  fanOutToUser(userId, { kind: 'dcc-transfers-cleared', ids: cleared.map((t) => t.id) });
  for (const t of cleared) {
    const file = t.file_id == null ? undefined : getDccFile(userId, t.file_id);
    if (file) fanOutToUser(userId, { kind: 'dcc-file', file });
  }
}

/**
 * The received file stays in Files (#1133). A partial is deleted with the row,
 * since nothing else would reach those bytes, but only with `?partial=delete`;
 * without it, 409 with `partial: true`.
 */
router.delete('/:id', (req: Request, res: Response) => {
  const id = rowId(req);
  const t = id == null ? undefined : getDccTransfer(req.user!.id, id);
  if (!t) {
    res.status(404).json({ error: 'transfer not found' });
    return;
  }
  if (DCC_ACTIVE_STATES.has(t.state)) {
    res.status(409).json({ error: 'cancel the transfer before clearing it' });
    return;
  }
  if (holdsDccPartial(t) && req.query.partial !== 'delete') {
    res.status(409).json({ error: 'transfer holds a partial download', partial: true });
    return;
  }
  clearDccTransfer(req.user!.id, t.id);
  afterCleared(req.user!.id, [t]);
  res.json({ ids: [t.id] });
});

/** Files stay, and so does a transfer still holding a partial download (#1133). */
router.post('/clear', (req: Request, res: Response) => {
  const cleared = clearFinishedDccTransfers(req.user!.id);
  if (cleared.length) afterCleared(req.user!.id, cleared);
  res.json({ ids: cleared.map((t) => t.id) });
});

router.get('/files', (req: Request, res: Response) => {
  res.json({ files: listDccFiles(req.user!.id) });
});

router.get('/files/:id/file', (req: Request, res: Response, next: NextFunction) => {
  const id = rowId(req);
  const file = id == null ? undefined : getDccFileRow(req.user!.id, id);
  if (!file) {
    res.status(404).json({ error: 'file not found' });
    return;
  }
  sendDccFile(res, next, file.path, file.size, file.name);
});

router.delete('/files/:id', (req: Request, res: Response) => {
  const id = rowId(req);
  const file = id == null ? undefined : getDccFileRow(req.user!.id, id);
  if (!file) {
    res.status(404).json({ error: 'file not found' });
    return;
  }
  if (dccFileSending(req.user!.id, file.id)) {
    sending(res);
    return;
  }
  deleteDccFile(req.user!.id, file);
  res.json({ ok: true });
});

// Writes are blocked for paused accounts by the central requireAuth gate (#573).

router.post('/:id/accept', needsReceive, (req: Request, res: Response) => {
  const id = rowId(req);
  if (id == null) {
    res.status(404).json({ error: 'transfer not found' });
    return;
  }
  const result = ircManager.acceptDccTransfer(req.user!.id, id);
  if (result === 'not-found') {
    res.status(404).json({ error: 'transfer not found' });
    return;
  }
  if (result === 'not-pending') {
    res.status(409).json({ error: 'transfer is not awaiting approval' });
    return;
  }
  if (result === 'not-connected') {
    res.status(409).json({ error: 'network not connected' });
    return;
  }
  res.json({ transfer: getDccTransfer(req.user!.id, id) });
});

router.post('/:id/reject', (req: Request, res: Response) => {
  const id = rowId(req);
  if (id == null || !ircManager.rejectDccTransfer(req.user!.id, id)) {
    res.status(404).json({ error: 'transfer not found' });
    return;
  }
  res.json({ transfer: getDccTransfer(req.user!.id, id) });
});

router.post('/:id/cancel', (req: Request, res: Response) => {
  const id = rowId(req);
  if (id == null || !ircManager.cancelDccTransfer(req.user!.id, id)) {
    res.status(404).json({ error: 'transfer not found' });
    return;
  }
  res.json({ transfer: getDccTransfer(req.user!.id, id) });
});

/** A retry is a new row at the front of its bot's queue, which resumes the
 *  partial (#1085). */
router.post('/:id/retry', needsReceive, (req: Request, res: Response) => {
  const id = rowId(req);
  const row = id == null ? undefined : getDccTransfer(req.user!.id, id);
  if (!row) {
    res.status(404).json({ error: 'transfer not found' });
    return;
  }
  // Only failed or stalled: a cancel or reject was the user's own choice.
  if (row.pack == null || (row.state !== 'failed' && row.state !== 'stalled')) {
    res
      .status(409)
      .json({ error: 'only a queued pack that ended without its file can be retried' });
    return;
  }
  const result = ircManager.retryXdcc(req.user!.id, row);
  if (result === 'not-connected') {
    res.status(409).json({ error: 'network not connected' });
    return;
  }
  if (result === 'not-queued') {
    res.status(409).json({ error: 'that pack is already in the queue' });
    return;
  }
  res.json({ transfer: getDccTransfer(req.user!.id, result) });
});

// null empties the queue; undefined means a 400 was sent.
function packsFrom(req: Request, res: Response, allowNull: boolean): number[] | null | undefined {
  const raw = req.body?.packs;
  if (raw === null && allowNull) return null;
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    !raw.every((p) => Number.isSafeInteger(p) && (p as number) >= 0)
  ) {
    res.status(400).json({ error: 'packs must be a list of pack numbers' });
    return undefined;
  }
  if (raw.length > XDCC_MAX_PACKS) {
    res.status(400).json({
      error: `at most ${XDCC_MAX_PACKS} packs at a time`,
    });
    return undefined;
  }
  return raw as number[];
}

/**
 * One queue per bot on a network (#1085); the next pack is asked for once
 * nothing of that bot's is out. A pack already waiting or out is skipped.
 */
router.post('/xdcc', needsReceive, (req: Request, res: Response) => {
  const t = peerTarget(req, res, 'an XDCC bot is a nick, not a channel');
  if (!t) return;
  const packs = packsFrom(req, res, false);
  if (!packs) return;
  const ids = ircManager.queueXdcc(req.user!.id, t.networkId, t.nick, packs);
  if (ids === null) {
    res.status(409).json({ error: 'network not connected' });
    return;
  }
  res.json({ transfers: ids.map((id) => getDccTransfer(req.user!.id, id)).filter(Boolean) });
});

/**
 * `packs: null` empties the bot's queue (#1085). A pack already asked for is
 * cancelled, which tells the bot. Needs no grant.
 */
router.post('/xdcc/remove', (req: Request, res: Response) => {
  const t = peerTarget(req, res, 'an XDCC bot is a nick, not a channel');
  if (!t) return;
  const packs = packsFrom(req, res, true);
  if (packs === undefined) return;
  res.json({ removed: ircManager.unqueueXdcc(req.user!.id, t.networkId, t.nick, packs) });
});

// Ownership-checked, so no route using it can act on a network the caller
// does not own.
function peerTarget(
  req: Request,
  res: Response,
  channelRefusal = 'a DCC chat is with a person, not a channel',
): { networkId: number; nick: string } | null {
  const networkId = Number(req.body?.networkId);
  const nick = typeof req.body?.nick === 'string' ? req.body.nick.trim() : '';
  if (!Number.isInteger(networkId) || networkId <= 0 || !nick) {
    res.status(400).json({ error: 'networkId and nick are required' });
    return null;
  }
  // Whitespace in a nick would become extra CTCP parameters on the wire; a
  // `=`-prefixed one would name a buffer rather than a peer.
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f]/.test(nick) || nick.startsWith('=')) {
    res.status(400).json({ error: 'not a valid nick' });
    return null;
  }
  // A channel name would broadcast the offer to the whole channel.
  if (isChannelTarget(nick)) {
    res.status(400).json({ error: channelRefusal });
    return null;
  }
  // A list or a STATUSMSG target would reach a channel too (`bob,#room`,
  // `@#room`).
  if (!isSinglePeerTarget(nick)) {
    res.status(400).json({ error: 'not a single nick' });
    return null;
  }
  if (!getNetwork(networkId, req.user!.id)) {
    res.status(404).json({ error: 'network not found' });
    return null;
  }
  return { networkId, nick };
}

/** Returns as soon as the offer is sent; the outcome lands in the `=nick` buffer. */
router.post('/chat', needsChat, (req: Request, res: Response) => {
  const t = peerTarget(req, res);
  if (!t) return;
  const passive = req.body?.passive === true;
  // `secure` (#1157): KVIrc's SCHAT, the chat over TLS.
  const secure = req.body?.secure === true;
  if (!ircManager.dccChatOpen(req.user!.id, t.networkId, t.nick, { passive, secure })) {
    res.status(409).json({ error: 'network not connected' });
    return;
  }
  res.json({ ok: true, target: `=${t.nick}` });
});

/** Answers as soon as the offer is out (#1086); progress arrives over the WS. */
router.post('/send', needsSend, (req: Request, res: Response) => {
  const t = peerTarget(req, res, 'a DCC file goes to a person, not a channel');
  if (!t) return;
  const fileId = Number(req.body?.fileId);
  const file = Number.isInteger(fileId) && fileId > 0 ? getDccFileRow(req.user!.id, fileId) : null;
  if (!file) {
    res.status(404).json({ error: 'file not found' });
    return;
  }
  const result = ircManager.dccSendFile(req.user!.id, t.networkId, t.nick, file, {
    passive: req.body?.passive === true,
    // `secure` (#1157): KVIrc's SSEND, the transfer over TLS.
    secure: req.body?.secure === true,
  });
  if ('error' in result) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ transfer: getDccTransfer(req.user!.id, result.transferId) });
});

router.post('/chat/close', (req: Request, res: Response) => {
  const t = peerTarget(req, res);
  if (!t) return;
  if (!ircManager.dccChatClose(req.user!.id, t.networkId, t.nick)) {
    res.status(404).json({ error: 'no live DCC chat with that peer' });
    return;
  }
  res.json({ ok: true });
});

export default router;

/**
 * Completes an upload session for purpose 'dcc-send' (#1086). The session's
 * checks (grant, size cap, limit, free disk) ran before the first byte.
 */
export async function answerDccUpload(
  userId: number,
  row: UploadSessionRow,
  sessionPath: string,
): Promise<UploadSessionResult> {
  const username = findUserById(userId)?.username || 'user';
  // Sync from resolving the name to the rename, so no other write can take the
  // name in between.
  const place = (from: string): string => {
    const dest = resolveDccDestination(username, row.filename, (p) => dccPathClaimed(userId, p));
    fs.renameSync(from, dest);
    return dest;
  };
  let dest: string;
  try {
    dest = place(sessionPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') {
      return { status: 503, body: { error: (err as Error).message } };
    }
    // EXDEV: the DCC folder is on another disk. Copy into it under a temporary
    // name, then pick the final one: the copy is slow, and a name chosen before it
    // could be taken meanwhile.
    const dir = path.dirname(resolveDccDestination(username, row.filename));
    if (!hasFreeSpaceFor(dir, row.size)) {
      return {
        status: 507,
        body: { error: 'not enough free disk space on the server for this file' },
      };
    }
    const part = path.join(dir, `.lurker-upload-${row.id}`);
    try {
      await fs.promises.copyFile(sessionPath, part);
      dest = place(part);
    } catch (copyErr) {
      fs.rmSync(part, { force: true });
      throw copyErr;
    }
  }
  try {
    // Session files are owner-only; a kept file is as readable as a received one.
    fs.chmodSync(dest, 0o644);
  } catch {
    // A filesystem without POSIX modes.
  }
  const file = keepUploadedDccFile(userId, {
    path: dest,
    name: path.basename(dest),
    size: row.size,
  });
  fanOutToUser(userId, { kind: 'dcc-file', file });
  return { status: 200, body: { file } };
}
