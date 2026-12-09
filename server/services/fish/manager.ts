// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// FiSH (#1607): which names have a key, and what that does to a line going
// out or coming in. The format is codec.ts, the exchange dh1080.ts, the rows
// db/fishKeys.ts; ircManager and ircConnection call in here and nothing here
// touches a socket.
//
// A key is for a NAME on a network: a channel, or a nick. A DM's key is its
// peer's nick, whichever of the two is speaking.

import {
  deleteFishKey,
  getFishKey,
  listFishTargets,
  moveFishKey,
  setFishKey,
  setFishKeyMode,
  type FishKey,
} from '../../db/fishKeys.js';
import { foldTargetFor, networkCasemapping } from '../../db/buffers.js';
import {
  decryptFish,
  encryptFish,
  fishBody,
  maxFishPlainBytes,
  parseFishKey,
  type FishMode,
} from './codec.js';
import { isEncrypted } from '../../utils/secretCrypto.js';
import { dh1080Secret, formatDh1080, generateDh1080, parseDh1080 } from './dh1080.js';

/** Typed ahead of a line to send it in the clear in a keyed buffer (Quassel's
 *  convention). The prefix itself is not sent. */
export const PLAIN_PREFIX = '+p ';

// A line worth parsing in relayLine: almost none is.
const RELAY_HINT = /(?:\+OK |mcps |DH1080_)/;
// [@tags ][:nick!user@host ]COMMAND params :trailing
const RELAY_LINE =
  /^((?:@\S+ )?(?::([^\s!@]+)\S* )?)(PRIVMSG|NOTICE|TOPIC|332) (\S+(?: [^\s:]\S*)*) :?([\s\S]*)$/;

/** How long our half of an exchange waits for theirs. */
const KEYX_WAIT_MS = 5 * 60_000;

export type FishIncoming =
  // Not FiSH's, or FiSH's with no key to read it by: stored as it came.
  // `keyed`: there is a key for this name, so a line in the clear is notable.
  | { kind: 'plain'; keyed: boolean }
  | { kind: 'decrypted'; text: string }
  // A key, and a line that is FiSH's but not well-formed (cut by the network).
  | { kind: 'failed' };

export type FishKeyxOutcome =
  // Nothing of ours to do with it (not a DH1080 line).
  | { kind: 'none' }
  // An INIT from a nick that already has a key: not answered.
  | { kind: 'held' }
  // Theirs was no good; nothing stored.
  | { kind: 'refused'; reason: string }
  // A key now stands. `reply`: the FINISH to send back, when theirs was an INIT.
  | { kind: 'keyed'; mode: FishMode; modeOpen: boolean; reply?: string };

class FishManager {
  // The names with a key, folded, per `${userId}:${networkId}`: the question
  // asked of every incoming line.
  // Stamped with the casemapping the folds were made under: it can change
  // under a live connection (a 005), and the rows are filed again when it
  // does (db/refoldBuffers).
  private keyed = new Map<string, { mapping: string | null; names: Set<string> }>();
  // Our half of an exchange we began, per `${userId}:${networkId}:${nick}`.
  private pending = new Map<string, { secret: bigint; at: number }>();

  private names(userId: number, networkId: number): Set<string> {
    const k = `${userId}:${networkId}`;
    const mapping = networkCasemapping(networkId);
    let entry = this.keyed.get(k);
    if (!entry || entry.mapping !== mapping) {
      entry = {
        mapping,
        names: new Set(listFishTargets(userId, networkId).map((t) => foldTargetFor(networkId, t))),
      };
      this.keyed.set(k, entry);
    }
    return entry.names;
  }

  // The set of names with a key changed on this network.
  private forget(userId: number, networkId: number): void {
    this.keyed.delete(`${userId}:${networkId}`);
    for (const fn of this.listeners) fn(userId, networkId);
  }

  private listeners: Array<(userId: number, networkId: number) => void> = [];
  /** Called when a network's keyed names may have changed. */
  onTargetsChanged(fn: (userId: number, networkId: number) => void): void {
    this.listeners.push(fn);
  }

  hasKey(userId: number, networkId: number, target: string): boolean {
    return this.names(userId, networkId).has(foldTargetFor(networkId, target));
  }

  getKey(userId: number, networkId: number, target: string): FishKey | null {
    if (!this.hasKey(userId, networkId, target)) return null;
    // A row that can't be unsealed (the instance's secret key was changed) is
    // no key. This is asked inside irc-framework's listeners, where a throw
    // ends the process.
    try {
      return getFishKey(userId, networkId, target);
    } catch (err) {
      console.warn(`[fish] key for network ${networkId} unreadable:`, (err as Error).message);
      return null;
    }
  }

  /** The names with a key on this network, as given. */
  targets(userId: number, networkId: number): string[] {
    return listFishTargets(userId, networkId);
  }

  /** `/setkey`: `input` as typed, mode prefix and all. */
  setKey(
    userId: number,
    networkId: number,
    target: string,
    input: string,
  ): { ok: true; mode: FishMode } | { ok: false; reason: string } {
    const parsed = parseFishKey(input);
    if (!parsed.ok) return parsed;
    // The at-rest wrapper passes through anything that already looks sealed,
    // and would then fail to unseal it on every read.
    if (isEncrypted(parsed.key)) return { ok: false, reason: 'that key can’t be stored' };
    setFishKey(userId, networkId, target, parsed.key, parsed.mode);
    this.forget(userId, networkId);
    return { ok: true, mode: parsed.mode };
  }

  delKey(userId: number, networkId: number, target: string): boolean {
    const had = deleteFishKey(userId, networkId, target);
    this.forget(userId, networkId);
    return had;
  }

  /** The conversation `from` is `to` now (a DM's peer changed nick, a channel
   *  was renamed, two buffers were merged). True when a key moved. */
  rename(userId: number, networkId: number, from: string, to: string): boolean {
    if (!this.hasKey(userId, networkId, from)) return false;
    const moved = moveFishKey(userId, networkId, from, to);
    this.forget(userId, networkId);
    return moved;
  }

  /**
   * A line the user is sending to `target`. `key`: what to send `text` under,
   * or null when it goes as it is: no key for the name, the `+p ` escape
   * (taken off `text` here, and only where there is a key to escape), or a
   * line that is FiSH's already, as from a bouncer client doing its own.
   */
  outgoing(
    userId: number,
    networkId: number,
    target: string,
    text: string,
  ): { key: FishKey | null; text: string; unreadable?: true } {
    const key = this.getKey(userId, networkId, target);
    // A key that is there and can't be unsealed: the caller sends nothing,
    // rather than in the clear to a name the user set a key for.
    if (!key)
      return this.hasKey(userId, networkId, target)
        ? { key, text, unreadable: true }
        : { key, text };
    // FiSH's already, if it reads as FiSH under this key. The prefix alone
    // says nothing: `+OK here it is` is someone's sentence, and is encrypted.
    const body = fishBody(text);
    if (body !== null && decryptFish(key.key, body) !== null) return { key: null, text };
    if (text.startsWith(PLAIN_PREFIX)) return { key: null, text: text.slice(PLAIN_PREFIX.length) };
    return { key, text };
  }

  /**
   * An upstream line as an attached IRC client is to see it (the bouncer
   * relays the network's own lines, not our rows): a PRIVMSG, /me, NOTICE,
   * TOPIC or 332 that reads under the name's key, with its text in place of
   * the ciphertext. Null for a private DH1080 NOTICE, which is ours to answer
   * and no client's to see. Anything else comes back as it was.
   */
  relayLine(
    userId: number,
    networkId: number,
    line: string,
    keyName: (target: string, nick: string) => string,
  ): string | null {
    if (!RELAY_HINT.test(line)) return line;
    const m = RELAY_LINE.exec(line);
    if (!m) return line;
    const [, head, nick, command, params, trailing] = m as unknown as string[];
    const names = params!.split(' ');
    const target = command === '332' ? names[names.length - 1]! : names[0]!;
    const name = keyName(target, nick ?? '');
    if (command === 'NOTICE' && name !== target && parseDh1080(trailing!)) return null;
    // eslint-disable-next-line no-control-regex
    const action = /^\u0001ACTION ([\s\S]*?)\u0001?$/.exec(trailing!);
    const read = this.incoming(userId, networkId, name, action ? action[1]! : trailing!);
    if (read.kind !== 'decrypted') return line;
    const text = action ? `\u0001ACTION ${read.text}\u0001` : read.text;
    return `${head}${command} ${params} :${text}`;
  }

  encrypt(key: FishKey, text: string): string {
    return encryptFish(key.key, key.mode, text);
  }

  /** The most text, in bytes, that fits a FiSH line of `budget` characters
   *  under this key. */
  maxPlainBytes(key: FishKey, budget: number): number {
    return maxFishPlainBytes(key.mode, budget);
  }

  /**
   * A line that arrived under the name `keyTarget` (the channel, or a DM's
   * peer). A key made by an exchange that named no mode takes the mode of the
   * first line of THEIRS read with it (`fromPeer`: live, and not our own
   * echo): ZNC and KVIrc say nothing and then speak CBC.
   */
  incoming(
    userId: number,
    networkId: number,
    keyTarget: string,
    text: string,
    fromPeer = false,
  ): FishIncoming {
    const key = this.getKey(userId, networkId, keyTarget);
    // HexChat ends an encrypted /me with a space ahead of the closing \x01.
    const body = fishBody(text)?.trimEnd() ?? null;
    if (!key || !body) return { kind: 'plain', keyed: !!key };
    const plain = decryptFish(key.key, body);
    if (!plain) return { kind: 'failed' };
    if (key.modeOpen && fromPeer) setFishKeyMode(userId, networkId, keyTarget, plain.mode);
    return { kind: 'decrypted', text: plain.text };
  }

  /** `/keyx`: the NOTICE that begins an exchange with `nick`. */
  beginKeyx(userId: number, networkId: number, nick: string, now = Date.now()): string {
    const pair = generateDh1080();
    this.sweep(now);
    this.pending.set(this.pendingKey(userId, networkId, nick), { secret: pair.secret, at: now });
    return formatDh1080('init', pair.publicKey, true);
  }

  /**
   * A NOTICE from `nick` to us. An INIT is answered and the key stored, as
   * every FiSH client does unasked; a FINISH completes an exchange we began
   * (one we did not begin is not ours to accept: anyone could send it).
   */
  handleKeyx(
    userId: number,
    networkId: number,
    nick: string,
    text: string,
    now = Date.now(),
  ): FishKeyxOutcome {
    const msg = parseDh1080(text);
    if (!msg) return { kind: 'none' };
    const pk = this.pendingKey(userId, networkId, nick);
    if (msg.kind === 'init') {
      // A key that stands is not replaced because someone asked: whoever holds
      // the nick could swap a key the two agreed elsewhere for one of their
      // own, with nobody watching. The user answers with /keyx.
      if (this.hasKey(userId, networkId, nick)) return { kind: 'held' };
      const pair = generateDh1080();
      const key = dh1080Secret(pair.secret, msg.publicKey);
      if (!key) return { kind: 'refused', reason: 'their key was not valid' };
      // They named CBC or they named nothing. Nothing is ECB by the letter,
      // and CBC in two clients that never say: left open for their first line.
      const mode: FishMode = msg.cbc ? 'cbc' : 'ecb';
      this.store(userId, networkId, nick, key, mode, !msg.cbc);
      this.pending.delete(pk);
      return {
        kind: 'keyed',
        mode,
        modeOpen: !msg.cbc,
        reply: formatDh1080('finish', pair.publicKey, msg.cbc),
      };
    }
    const ours = this.pending.get(pk);
    this.pending.delete(pk);
    if (!ours || now - ours.at > KEYX_WAIT_MS) {
      return { kind: 'refused', reason: 'no key exchange was waiting for it' };
    }
    const key = dh1080Secret(ours.secret, msg.publicKey);
    if (!key) return { kind: 'refused', reason: 'their key was not valid' };
    const mode: FishMode = msg.cbc ? 'cbc' : 'ecb';
    this.store(userId, networkId, nick, key, mode, !msg.cbc);
    return { kind: 'keyed', mode, modeOpen: !msg.cbc };
  }

  private store(
    userId: number,
    networkId: number,
    nick: string,
    key: string,
    mode: FishMode,
    modeOpen: boolean,
  ): void {
    setFishKey(userId, networkId, nick, key, mode, modeOpen);
    this.forget(userId, networkId);
  }

  private pendingKey(userId: number, networkId: number, nick: string): string {
    return `${userId}:${networkId}:${foldTargetFor(networkId, nick)}`;
  }

  private sweep(now: number): void {
    for (const [k, v] of this.pending) if (now - v.at > KEYX_WAIT_MS) this.pending.delete(k);
  }

  /** For tests. */
  reset(): void {
    this.keyed.clear();
    this.pending.clear();
  }
}

const fishManager = new FishManager();
export default fishManager;
