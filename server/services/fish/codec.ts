// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// FiSH's message format (#1607): `+OK <ciphertext>`, as mIRC's FiSH, HexChat's
// fishlim, ZNC's crypt module, KVIrc and Quassel write it. Pure functions; the
// keys and what is keyed live in manager.ts.
//
// Two modes share the prefix:
//   ECB  `+OK <fish-base64>`   the original. Each 8-byte block is 12
//        characters of a base64 that is FiSH's own.
//   CBC  `+OK *<base64>`       Mircryption's. Standard base64 of an 8-byte IV
//        and the ciphertext.
// Neither authenticates anything: a wrong key decrypts to noise, not to an
// error, and a line can be replayed or cut. That is the scheme, and what its
// users already have.

import { randomBytes } from 'crypto';
import { Blowfish, BLOCK_BYTES, MAX_KEY_BYTES } from './blowfish.js';

export type FishMode = 'cbc' | 'ecb';

/** What a new key uses unless it says otherwise (`ecb:`). */
export const DEFAULT_MODE: FishMode = 'cbc';

const PREFIXES = ['+OK ', 'mcps '] as const;
const SEND_PREFIX = '+OK ';

const FISH_B64 = './0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const FISH_UNB64 = new Int8Array(128).fill(-1);
for (let i = 0; i < FISH_B64.length; i++) FISH_UNB64[FISH_B64.charCodeAt(i)] = i;

export type ParsedKey = { ok: true; key: string; mode: FishMode } | { ok: false; reason: string };

/**
 * A key as the user types it: `secret`, `cbc:secret` or `ecb:secret` (the
 * prefix every FiSH client takes, in any case). 1 to 56 bytes of UTF-8: longer
 * is more than Blowfish defines, and clients disagree on what to do with it.
 */
export function parseFishKey(input: string): ParsedKey {
  let mode = DEFAULT_MODE;
  let key = input;
  const prefix = /^(cbc|ecb):/i.exec(input);
  if (prefix) {
    mode = prefix[1]!.toLowerCase() as FishMode;
    key = input.slice(prefix[0].length);
  }
  const bytes = Buffer.byteLength(key, 'utf8');
  if (bytes < 1) return { ok: false, reason: 'the key is empty' };
  if (bytes > MAX_KEY_BYTES) {
    return { ok: false, reason: `the key is longer than ${MAX_KEY_BYTES} bytes` };
  }
  if (/\s/.test(key)) return { ok: false, reason: 'the key has a space in it' };
  return { ok: true, key, mode };
}

/** The ciphertext of a line that is FiSH's (`+OK …`, or the older `mcps …`),
 *  else null. */
export function fishBody(text: string): string | null {
  for (const p of PREFIXES) {
    if (text.startsWith(p) && text.length > p.length) return text.slice(p.length);
  }
  return null;
}

function cipherFor(key: string): Blowfish {
  return new Blowfish(Buffer.from(key, 'utf8'));
}

function zeroPadded(text: string): Uint8Array {
  const raw = Buffer.from(text, 'utf8');
  const out = new Uint8Array(Math.ceil(Math.max(raw.length, 1) / BLOCK_BYTES) * BLOCK_BYTES);
  out.set(raw);
  return out;
}

function fishBase64(data: Uint8Array): string {
  let out = '';
  for (let o = 0; o < data.length; o += BLOCK_BYTES) {
    let left = ((data[o]! << 24) | (data[o + 1]! << 16) | (data[o + 2]! << 8) | data[o + 3]!) >>> 0;
    let right =
      ((data[o + 4]! << 24) | (data[o + 5]! << 16) | (data[o + 6]! << 8) | data[o + 7]!) >>> 0;
    // The right word first, six bits at a time from the low end.
    for (let i = 0; i < 6; i++) {
      out += FISH_B64[right & 0x3f];
      right >>>= 6;
    }
    for (let i = 0; i < 6; i++) {
      out += FISH_B64[left & 0x3f];
      left >>>= 6;
    }
  }
  return out;
}

function fishUnbase64(text: string): Uint8Array | null {
  if (text.length === 0 || text.length % 12 !== 0) return null;
  const out = new Uint8Array((text.length / 12) * BLOCK_BYTES);
  for (let b = 0; b * 12 < text.length; b++) {
    const words = [0, 0];
    for (let w = 0; w < 2; w++) {
      let word = 0;
      for (let i = 0; i < 6; i++) {
        const code = text.charCodeAt(b * 12 + w * 6 + i);
        const v = code < 128 ? FISH_UNB64[code]! : -1;
        if (v < 0) return null;
        // The sixth character holds only two bits of the word; the rest of it
        // falls off the top, as it does in every other implementation.
        word = (word | (v << (i * 6))) >>> 0;
      }
      words[w] = word;
    }
    const [right, left] = words as [number, number];
    const o = b * BLOCK_BYTES;
    out[o] = left >>> 24;
    out[o + 1] = (left >>> 16) & 0xff;
    out[o + 2] = (left >>> 8) & 0xff;
    out[o + 3] = left & 0xff;
    out[o + 4] = right >>> 24;
    out[o + 5] = (right >>> 16) & 0xff;
    out[o + 6] = (right >>> 8) & 0xff;
    out[o + 7] = right & 0xff;
  }
  return out;
}

/** `text` as one FiSH line under `key`. `iv` is for tests. */
export function encryptFish(key: string, mode: FishMode, text: string, iv?: Uint8Array): string {
  const bf = cipherFor(key);
  const plain = zeroPadded(text);
  if (mode === 'ecb') return SEND_PREFIX + fishBase64(bf.ecb(plain, false));
  const block = iv ?? randomBytes(BLOCK_BYTES);
  const body = Buffer.concat([block, bf.cbcEncrypt(plain, block)]);
  return `${SEND_PREFIX}*${body.toString('base64')}`;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

// Zero padding is cut at the first NUL, as every client does. What is left is
// the sender's bytes: UTF-8 from anything current, and read as Latin-1 when it
// is not, which is what an old client that never left its code page sent. A
// line break can't be part of a message and would be one once stored.
function plainText(data: Uint8Array): string {
  const nul = data.indexOf(0);
  const bytes = nul < 0 ? data : data.subarray(0, nul);
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    text = Buffer.from(bytes).toString('latin1');
  }
  return text.replace(/[\r\n]/g, ' ');
}

/**
 * The plaintext of a FiSH ciphertext (what follows the prefix), and the mode
 * it was sent in, read from the line itself: a `*` is CBC whatever the key was
 * set to, which is what lets two people who typed the same key into clients
 * with different defaults read each other. Null when it is not well-formed
 * (cut short by the network, or not FiSH at all). A wrong key is not an
 * error: nothing in the format can tell, and it comes back as noise.
 */
export function decryptFish(key: string, body: string): { text: string; mode: FishMode } | null {
  const bf = cipherFor(key);
  if (body.startsWith('*')) {
    const b64 = body.slice(1);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
    const data = Buffer.from(b64, 'base64');
    // The IV, and at least one block.
    if (data.length < 2 * BLOCK_BYTES || data.length % BLOCK_BYTES !== 0) return null;
    const plain = bf.cbcDecrypt(data.subarray(BLOCK_BYTES), data.subarray(0, BLOCK_BYTES));
    return { text: plainText(plain), mode: 'cbc' };
  }
  const data = fishUnbase64(body);
  if (!data) return null;
  return { text: plainText(bf.ecb(data, true)), mode: 'ecb' };
}

/** The length, in characters (all ASCII), of the FiSH line for `plainBytes`
 *  bytes of text. */
export function fishLineLength(mode: FishMode, plainBytes: number): number {
  const blocks = Math.ceil(Math.max(plainBytes, 1) / BLOCK_BYTES);
  if (mode === 'ecb') return SEND_PREFIX.length + blocks * 12;
  return SEND_PREFIX.length + 1 + Math.ceil(((blocks + 1) * BLOCK_BYTES) / 3) * 4;
}

/** The most text, in bytes, whose FiSH line is at most `budget` characters. 0
 *  when not even one block fits. */
export function maxFishPlainBytes(mode: FishMode, budget: number): number {
  let blocks = 0;
  while (fishLineLength(mode, (blocks + 1) * BLOCK_BYTES) <= budget) blocks++;
  return blocks * BLOCK_BYTES;
}
