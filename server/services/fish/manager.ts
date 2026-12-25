// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// FiSH (#1607): which names have a key, and what that does to a line going
// out or coming in. A key belongs to a name on a network: a channel, or a
// DM peer's nick.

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

/** Prefix that sends a line in the clear in a keyed buffer (Quassel's
 *  convention). The prefix itself is not sent. */
export const PLAIN_PREFIX = '+p ';

// Cheap pre-filter for relayLine.
const RELAY_HINT = /(?:\+OK |mcps |DH1080_)/;
// [@tags ][:nick!user@host ]COMMAND params :trailing
const RELAY_LINE =
  /^((?:@\S+ )?(?::([^\s!@]+)\S* )?)(PRIVMSG|NOTICE|TOPIC|332) (\S+(?: [^\s:]\S*)*) :?([\s\S]*)$/;

const KEYX_WAIT_MS = 5 * 60_000;

export type FishIncoming =
  // Not FiSH, or FiSH with no key to read it. `keyed`: the name has a key,
  // so a line in the clear is notable.
  | { kind: 'plain'; keyed: boolean }
  | { kind: 'decrypted'; text: string }
  // A key, and a FiSH line that does not decrypt (cut by the network).
  | { kind: 'failed' };

export type FishKeyxOutcome =
  // Not a DH1080 line.
  | { kind: 'none' }
  | { kind: 'refused'; reason: string }
  // `reply`: the FINISH to send back, when theirs was an INIT.
  | { kind: 'keyed'; mode: FishMode; modeOpen: boolean; reply?: string; replaced?: boolean };

class FishManager {
  // Folded names with a key, per `${userId}:${networkId}`. Stamped with the
  // casemapping they were folded under, which a 005 can change mid-connection.
  private keyed = new Map<string, { mapping: string | null; names: Set<string> }>();
  // Exchanges begun here, per `${userId}:${networkId}:${nick}`.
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

  private forget(userId: number, networkId: number): void {
    this.keyed.delete(`${userId}:${networkId}`);
    for (const fn of this.listeners) fn(userId, networkId);
  }

  private listeners: Array<(userId: number, networkId: number) => void> = [];
  onTargetsChanged(fn: (userId: number, networkId: number) => void): void {
    this.listeners.push(fn);
  }

  hasKey(userId: number, networkId: number, target: string): boolean {
    return this.names(userId, networkId).has(foldTargetFor(networkId, target));
  }

  getKey(userId: number, networkId: number, target: string): FishKey | null {
    if (!this.hasKey(userId, networkId, target)) return null;
    // A row that can't be unsealed (the instance's secret key changed) is no
    // key. Called inside irc-framework's listeners, where a throw ends the process.
    try {
      return getFishKey(userId, networkId, target);
    } catch (err) {
      console.warn(`[fish] key for network ${networkId} unreadable:`, (err as Error).message);
      return null;
    }
  }

  /** Unfolded, as the user gave them. */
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
    // then fails to unseal it on every read.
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

  /** For a peer nick change, channel rename or buffer merge. True when a key
   *  moved. */
  rename(userId: number, networkId: number, from: string, to: string): boolean {
    if (!this.hasKey(userId, networkId, from)) return false;
    const moved = moveFishKey(userId, networkId, from, to);
    this.forget(userId, networkId);
    return moved;
  }

  /**
   * `key` is null when `text` goes as it is: no key for the name, the `+p `
   * escape (stripped here, only where there is a key), or a line already
   * FiSH-encrypted by a bouncer client.
   */
  outgoing(
    userId: number,
    networkId: number,
    target: string,
    text: string,
  ): { key: FishKey | null; text: string; unreadable?: true } {
    const key = this.getKey(userId, networkId, target);
    // A key that can't be unsealed: the caller sends nothing rather than in
    // the clear to a name the user set a key for.
    if (!key)
      return this.hasKey(userId, networkId, target)
        ? { key, text, unreadable: true }
        : { key, text };
    // Already FiSH only if it decrypts under this key: `+OK here it is` can
    // be plain text, and is encrypted.
    const body = fishBody(text);
    if (body !== null && decryptFish(key.key, body) !== null) return { key: null, text };
    if (text.startsWith(PLAIN_PREFIX)) return { key: null, text: text.slice(PLAIN_PREFIX.length) };
    return { key, text };
  }

  /**
   * An upstream line as an attached bouncer client should see it: decrypted
   * when it reads under the name's key, otherwise unchanged. Null for a
   * private DH1080 NOTICE, which is answered here and not relayed.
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

  /** Plaintext bytes that fit a FiSH line of `budget` characters. */
  maxPlainBytes(key: FishKey, budget: number): number {
    return maxFishPlainBytes(key.mode, budget);
  }

  /**
   * A key from an exchange that named no mode takes the mode of the peer's
   * first line (`fromPeer`: live, and not an echo of ours): ZNC and KVIrc
   * name nothing and then speak CBC.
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

  /** `/keyx`: returns the NOTICE to send to `nick`. */
  beginKeyx(userId: number, networkId: number, nick: string, now = Date.now()): string {
    const pair = generateDh1080();
    this.sweep(now);
    this.pending.set(this.pendingKey(userId, networkId, nick), { secret: pair.secret, at: now });
    return formatDh1080('init', pair.publicKey, true);
  }

  /**
   * An INIT is answered and its key stored unasked, as every FiSH client
   * does. A FINISH is accepted only for an exchange begun here: anyone could
   * send one.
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
      // Answered even when the nick has a key: a peer that exchanges anew
      // each session expects it. `replaced` feeds the status line, the only
      // sign a key was swapped.
      const replaced = this.hasKey(userId, networkId, nick);
      const pair = generateDh1080();
      const key = dh1080Secret(pair.secret, msg.publicKey);
      if (!key) return { kind: 'refused', reason: 'their key was not valid' };
      // No mode named is ECB by the spec, but ZNC and KVIrc then speak CBC:
      // left open for their first line.
      const mode: FishMode = msg.cbc ? 'cbc' : 'ecb';
      this.store(userId, networkId, nick, key, mode, !msg.cbc);
      this.pending.delete(pk);
      return {
        kind: 'keyed',
        mode,
        modeOpen: !msg.cbc,
        replaced,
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
