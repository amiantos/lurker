// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// FiSH's message format (#1607), as mIRC's FiSH, fishlim and ZNC's crypt write it:
//   ECB  `+OK <fish-base64>`  each 8-byte block is 12 characters of FiSH's own base64
//   CBC  `+OK *<base64>`      standard base64 of an 8-byte IV and the ciphertext
// Neither mode authenticates: a wrong key decrypts to noise, not to an error.

import { randomBytes } from 'crypto';
import { Blowfish, BLOCK_BYTES, MAX_KEY_BYTES } from './blowfish.js';

export type FishMode = 'cbc' | 'ecb';

export const DEFAULT_MODE: FishMode = 'cbc';

const PREFIXES = ['+OK ', 'mcps '] as const;
const SEND_PREFIX = '+OK ';

const FISH_B64 = './0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const FISH_UNB64 = new Int8Array(128).fill(-1);
for (let i = 0; i < FISH_B64.length; i++) FISH_UNB64[FISH_B64.charCodeAt(i)] = i;

export type ParsedKey = { ok: true; key: string; mode: FishMode } | { ok: false; reason: string };

/**
 * `secret`, `cbc:secret` or `ecb:secret`, the prefix in any case. Keys over
 * 56 bytes are refused: clients disagree on what to do with them.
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

/** The ciphertext of a FiSH line (`+OK …`, or the older `mcps …`), else null. */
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
    // Right word first, six bits at a time from the low end.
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
        // The sixth character holds only two bits of the word; the rest
        // overflows and is dropped, as in every other implementation.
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

/** `iv` is for tests. */
export function encryptFish(key: string, mode: FishMode, text: string, iv?: Uint8Array): string {
  const bf = cipherFor(key);
  const plain = zeroPadded(text);
  if (mode === 'ecb') return SEND_PREFIX + fishBase64(bf.ecb(plain, false));
  const block = iv ?? randomBytes(BLOCK_BYTES);
  const body = Buffer.concat([block, bf.cbcEncrypt(plain, block)]);
  return `${SEND_PREFIX}*${body.toString('base64')}`;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

// Some senders pad as PKCS#7 does, n bytes of value n, where FiSH pads with
// zeros (#1755); the bytes would print as boxes. Read only off a line with no
// NUL, which zero padding leaves only when the text fills its last block. A
// zero-padded text that does, and ends in what reads as padding, loses only
// control characters. A CTCP's closing \x01 is kept: \x01 comes in pairs, so a
// last one that makes the count even closes a CTCP, and an odd one is padding.
function pkcsPaddingLength(data: Uint8Array): number {
  const n = data[data.length - 1]!;
  if (n < 1 || n > BLOCK_BYTES) return 0;
  for (let i = data.length - n; i < data.length; i++) if (data[i] !== n) return 0;
  if (n === 1 && data.filter((b) => b === 1).length % 2 === 0) return 0;
  return n;
}

// Zero padding is cut at the first NUL, as every client does. Bytes that are
// not UTF-8 are read as Latin-1, for old clients. Line breaks are replaced so a
// decrypted line cannot become two.
function plainText(data: Uint8Array): string {
  const nul = data.indexOf(0);
  const bytes =
    nul < 0 ? data.subarray(0, data.length - pkcsPaddingLength(data)) : data.subarray(0, nul);
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    text = Buffer.from(bytes).toString('latin1');
  }
  return text.replace(/[\r\n]/g, ' ');
}

/**
 * The mode is read from the line (`*` is CBC), not from the key's setting, so
 * clients with different defaults interoperate. Null when malformed; a wrong
 * key returns noise.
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

/** Characters (all ASCII) in the FiSH line for `plainBytes` bytes of text. */
export function fishLineLength(mode: FishMode, plainBytes: number): number {
  const blocks = Math.ceil(Math.max(plainBytes, 1) / BLOCK_BYTES);
  if (mode === 'ecb') return SEND_PREFIX.length + blocks * 12;
  return SEND_PREFIX.length + 1 + Math.ceil(((blocks + 1) * BLOCK_BYTES) / 3) * 4;
}

/** Bytes of text that fit a FiSH line of `budget` characters; 0 when not even
 *  one block fits. */
export function maxFishPlainBytes(mode: FishMode, budget: number): number {
  let blocks = 0;
  while (fishLineLength(mode, (blocks + 1) * BLOCK_BYTES) <= budget) blocks++;
  return blocks * BLOCK_BYTES;
}
