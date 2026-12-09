// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// DH1080, FiSH's key exchange for a query (#1607): Diffie-Hellman over a fixed
// 1080-bit prime, carried in two NOTICEs,
//   DH1080_INIT <public>[ CBC]
//   DH1080_FINISH <public>[ CBC]
// and the key both ends then hold is the SHA-256 of the shared secret. Nothing
// authenticates either NOTICE: whoever can change them in transit (the network
// itself) can sit in the middle. It keeps a conversation from being read off
// the wire by anyone else, and that is all it has ever done.

import { createHash, randomBytes } from 'crypto';

const PRIME = BigInt(
  '0x' +
    'FBE1022E23D213E8ACFA9AE8B9DFADA3EA6B7AC7A7B7E95AB5EB2DF858921FEADE95E6AC7BE7DE6A' +
    'DBAB8A783E7AF7A7FA6A2B7BEB1E72EAE2B72F9FA2BFB2A2EFBEFAC868BADB3E828FA8BADFADA3E4' +
    'CC1BE7E8AFE85E9698A783EB68FA07A77AB6AD7BEB618ACF9CA2897EB28A6189EFA07AB99A8A7FA9' +
    'AE299EFA7BA66DEAFEFBEFBF0B7D8B',
);
const PRIME_BYTES = 135;
/** What a public key is on the wire: 135 bytes as 180 characters, and an `A`. */
const PUBLIC_CHARS = 181;

function bytesOf(n: bigint): Buffer {
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return Buffer.from(hex, 'hex');
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

// DH1080's base64: the standard alphabet, cut at the padding, and an `A` in
// its place when there was none.
function encode(data: Buffer): string {
  const b64 = data.toString('base64');
  const pad = b64.indexOf('=');
  return pad < 0 ? `${b64}A` : b64.slice(0, pad);
}

function decode(text: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]+$/.test(text)) return null;
  let b64 = text.length % 4 === 1 && text.endsWith('A') ? text.slice(0, -1) : text;
  if (b64.length % 4 === 1) return null;
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64');
}

export interface Dh1080Keypair {
  /** Kept until the other half arrives; never sent. */
  secret: bigint;
  /** As it goes in the NOTICE. */
  publicKey: string;
}

/** A keypair for one exchange. */
export function generateDh1080(): Dh1080Keypair {
  for (;;) {
    const secret = (BigInt(`0x${randomBytes(PRIME_BYTES).toString('hex')}`) % (PRIME - 3n)) + 2n;
    const pub = bytesOf(modPow(2n, secret, PRIME));
    // A public value with a zero top byte is a byte short and encodes to fewer
    // characters, which HexChat and Quassel refuse by length. One in 256.
    if (pub.length !== PRIME_BYTES) continue;
    return { secret, publicKey: encode(pub) };
  }
}

/**
 * The FiSH key both ends share: ours with `theirPublic` from the wire. Null
 * when theirs is not a usable public value (malformed, or one of the trivial
 * values that make the secret a constant).
 */
export function dh1080Secret(secret: bigint, theirPublic: string): string | null {
  if (theirPublic.length !== PUBLIC_CHARS) return null;
  const raw = decode(theirPublic);
  if (!raw || raw.length === 0) return null;
  const y = BigInt(`0x${raw.toString('hex')}`);
  if (y <= 1n || y >= PRIME - 1n) return null;
  // Hashed as the reference does: the secret's bytes with no leading zeros.
  const shared = bytesOf(modPow(y, secret, PRIME));
  return encode(createHash('sha256').update(shared).digest());
}

export type Dh1080Message = { kind: 'init' | 'finish'; publicKey: string; cbc: boolean };

/**
 * A NOTICE's text as a DH1080 message, else null. `cbc`: the sender asked for
 * (or agreed to) CBC. Written three ways in the wild: a ` CBC` suffix
 * (HexChat, Quassel), `DH1080_INIT_CBC` as the word (ZNC reads it), and
 * `DH1080_INIT_cbc` (KVIrc).
 */
export function parseDh1080(text: string): Dh1080Message | null {
  const m = /^DH1080_(INIT|FINISH)(_CBC)? ([A-Za-z0-9+/]+)(?: (\S+))?\s*$/i.exec(text);
  if (!m) return null;
  return {
    kind: m[1]!.toUpperCase() === 'INIT' ? 'init' : 'finish',
    publicKey: m[3]!,
    cbc: !!m[2] || m[4]?.toUpperCase() === 'CBC',
  };
}

export function formatDh1080(kind: 'init' | 'finish', publicKey: string, cbc: boolean): string {
  return `DH1080_${kind === 'init' ? 'INIT' : 'FINISH'} ${publicKey}${cbc ? ' CBC' : ''}`;
}
