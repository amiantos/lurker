// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Blowfish, for FiSH (#1607). Written out because Node's OpenSSL no longer has
// it: the `bf-*` ciphers live in the legacy provider, which is not loaded (and
// not built at all in some distributions). Used for nothing else: Blowfish's
// 64-bit block is a weakness FiSH's users have accepted, not one to spread.
//
// Blocks are big-endian, as in the reference implementation and OpenSSL.

import { PI_WORDS } from './blowfishTables.js';

const ROUNDS = 16;
export const BLOCK_BYTES = 8;
/** The longest key the algorithm defines (448 bits). */
export const MAX_KEY_BYTES = 56;

export class Blowfish {
  private readonly p = new Uint32Array(ROUNDS + 2);
  private readonly s = new Uint32Array(4 * 256);

  constructor(key: Uint8Array) {
    if (key.length < 1 || key.length > MAX_KEY_BYTES) {
      throw new RangeError(`Blowfish key must be 1 to ${MAX_KEY_BYTES} bytes`);
    }
    for (let i = 0; i < this.p.length; i++) this.p[i] = PI_WORDS[i]!;
    for (let i = 0; i < this.s.length; i++) this.s[i] = PI_WORDS[this.p.length + i]!;
    // The key, cycled, XORed over the P-array.
    let k = 0;
    for (let i = 0; i < this.p.length; i++) {
      let word = 0;
      for (let b = 0; b < 4; b++) {
        word = ((word << 8) | key[k]!) >>> 0;
        k = (k + 1) % key.length;
      }
      this.p[i] = (this.p[i]! ^ word) >>> 0;
    }
    // Then every subkey replaced by the cipher's own output, in order.
    const block: [number, number] = [0, 0];
    for (let i = 0; i < this.p.length; i += 2) {
      this.encipher(block);
      this.p[i] = block[0];
      this.p[i + 1] = block[1];
    }
    for (let i = 0; i < this.s.length; i += 2) {
      this.encipher(block);
      this.s[i] = block[0];
      this.s[i + 1] = block[1];
    }
  }

  private f(x: number): number {
    const s = this.s;
    const a = s[x >>> 24]!;
    const b = s[256 + ((x >>> 16) & 0xff)]!;
    const c = s[512 + ((x >>> 8) & 0xff)]!;
    const d = s[768 + (x & 0xff)]!;
    return ((((a + b) >>> 0) ^ c) + d) >>> 0;
  }

  private encipher(block: [number, number]): void {
    let [l, r] = block;
    for (let i = 0; i < ROUNDS; i++) {
      l = (l ^ this.p[i]!) >>> 0;
      r = (r ^ this.f(l)) >>> 0;
      [l, r] = [r, l];
    }
    [l, r] = [r, l];
    block[0] = (l ^ this.p[ROUNDS + 1]!) >>> 0;
    block[1] = (r ^ this.p[ROUNDS]!) >>> 0;
  }

  private decipher(block: [number, number]): void {
    let [l, r] = block;
    for (let i = ROUNDS + 1; i > 1; i--) {
      l = (l ^ this.p[i]!) >>> 0;
      r = (r ^ this.f(l)) >>> 0;
      [l, r] = [r, l];
    }
    [l, r] = [r, l];
    block[0] = (l ^ this.p[0]!) >>> 0;
    block[1] = (r ^ this.p[1]!) >>> 0;
  }

  /** ECB over whole blocks. `data.length` must be a multiple of 8. */
  ecb(data: Uint8Array, decrypt: boolean): Uint8Array {
    const out = new Uint8Array(wholeBlocks(data));
    const block: [number, number] = [0, 0];
    for (let o = 0; o < data.length; o += BLOCK_BYTES) {
      block[0] = readWord(data, o);
      block[1] = readWord(data, o + 4);
      if (decrypt) this.decipher(block);
      else this.encipher(block);
      writeWord(out, o, block[0]);
      writeWord(out, o + 4, block[1]);
    }
    return out;
  }

  /** CBC encryption of whole blocks under `iv` (8 bytes). */
  cbcEncrypt(data: Uint8Array, iv: Uint8Array): Uint8Array {
    const out = new Uint8Array(wholeBlocks(data));
    const block: [number, number] = [0, 0];
    let pl = readWord(iv, 0);
    let pr = readWord(iv, 4);
    for (let o = 0; o < data.length; o += BLOCK_BYTES) {
      block[0] = (readWord(data, o) ^ pl) >>> 0;
      block[1] = (readWord(data, o + 4) ^ pr) >>> 0;
      this.encipher(block);
      [pl, pr] = block;
      writeWord(out, o, pl);
      writeWord(out, o + 4, pr);
    }
    return out;
  }

  /** CBC decryption of whole blocks under `iv` (8 bytes). */
  cbcDecrypt(data: Uint8Array, iv: Uint8Array): Uint8Array {
    const out = new Uint8Array(wholeBlocks(data));
    const block: [number, number] = [0, 0];
    let pl = readWord(iv, 0);
    let pr = readWord(iv, 4);
    for (let o = 0; o < data.length; o += BLOCK_BYTES) {
      const cl = readWord(data, o);
      const cr = readWord(data, o + 4);
      block[0] = cl;
      block[1] = cr;
      this.decipher(block);
      writeWord(out, o, (block[0] ^ pl) >>> 0);
      writeWord(out, o + 4, (block[1] ^ pr) >>> 0);
      pl = cl;
      pr = cr;
    }
    return out;
  }
}

function wholeBlocks(data: Uint8Array): number {
  if (data.length % BLOCK_BYTES !== 0) throw new RangeError('Blowfish data must be whole blocks');
  return data.length;
}

function readWord(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}

function writeWord(b: Uint8Array, o: number, w: number): void {
  b[o] = w >>> 24;
  b[o + 1] = (w >>> 16) & 0xff;
  b[o + 2] = (w >>> 8) & 0xff;
  b[o + 3] = w & 0xff;
}
