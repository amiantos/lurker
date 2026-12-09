// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { Blowfish } from './blowfish.js';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const bytes = (h: string) => Buffer.from(h, 'hex');

describe('Blowfish', () => {
  // Bruce Schneier's published test vectors (key, plaintext, ciphertext).
  it.each([
    ['0000000000000000', '0000000000000000', '4ef997456198dd78'],
    ['ffffffffffffffff', 'ffffffffffffffff', '51866fd5b85ecb8a'],
    ['3000000000000000', '1000000000000001', '7d856f9a613063f2'],
    ['1111111111111111', '1111111111111111', '2466dd878b963c9d'],
    ['0123456789abcdef', '1111111111111111', '61f9c3802281b096'],
    ['fedcba9876543210', '0123456789abcdef', '0aceab0fc6a0a28d'],
  ])('key %s', (key, plain, cipher) => {
    const bf = new Blowfish(bytes(key));
    expect(hex(bf.ecb(bytes(plain), false))).toBe(cipher);
    expect(hex(bf.ecb(bytes(cipher), true))).toBe(plain);
  });

  // The same set's variable-length keys: a prefix of one 24-byte key.
  it.each([
    [1, 'f9ad597c49db005e'],
    [2, 'e91d21c1d961a6d6'],
    [8, 'e87a244e2cc85e82'],
    [16, '93142887ee3be15c'],
    [24, '05044b62fa52d080'],
  ])('a %i-byte key', (length, cipher) => {
    const key = bytes('f0e1d2c3b4a5968778695a4b3c2d1e0f0011223344556677').subarray(0, length);
    expect(hex(new Blowfish(key).ecb(bytes('fedcba9876543210'), false))).toBe(cipher);
  });

  it('CBC, against the reference vector', () => {
    const bf = new Blowfish(bytes('0123456789abcdeff0e1d2c3b4a59687'));
    const iv = bytes('fedcba9876543210');
    const plain = Buffer.from('7654321 Now is the time for \0\0\0\0', 'latin1');
    const cipher = '6b77b4d63006dee605b156e27403979358deb9e7154616d959f1652bd5ff92cc';
    expect(hex(bf.cbcEncrypt(plain, iv))).toBe(cipher);
    expect(Buffer.from(bf.cbcDecrypt(bytes(cipher), iv))).toEqual(plain);
  });

  it('refuses a key it has no definition for, and a part block', () => {
    expect(() => new Blowfish(new Uint8Array(0))).toThrow(RangeError);
    expect(() => new Blowfish(new Uint8Array(57))).toThrow(RangeError);
    expect(() => new Blowfish(new Uint8Array(56))).not.toThrow();
    expect(() => new Blowfish(bytes('00')).ecb(new Uint8Array(7), false)).toThrow(RangeError);
  });
});
