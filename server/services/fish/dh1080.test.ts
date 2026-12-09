// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { dh1080Secret, formatDh1080, generateDh1080, parseDh1080 } from './dh1080.js';

const encoded = (last: number) =>
  `${Buffer.concat([Buffer.alloc(134), Buffer.from([last])]).toString('base64')}A`;

describe('DH1080', () => {
  it('gives both ends one 43-character key', () => {
    for (let i = 0; i < 5; i++) {
      const a = generateDh1080();
      const b = generateDh1080();
      // What HexChat and Quassel check before anything else.
      expect(a.publicKey).toHaveLength(181);
      expect(a.publicKey.endsWith('A')).toBe(true);
      const ka = dh1080Secret(a.secret, b.publicKey);
      const kb = dh1080Secret(b.secret, a.publicKey);
      expect(ka).not.toBeNull();
      expect(ka).toBe(kb);
      expect(ka).toMatch(/^[A-Za-z0-9+/]{43}$/);
    }
  });

  it('a fresh pair each time', () => {
    expect(generateDh1080().publicKey).not.toBe(generateDh1080().publicKey);
  });

  it('refuses a public value that is malformed or trivial', () => {
    const { secret, publicKey } = generateDh1080();
    expect(dh1080Secret(secret, publicKey.slice(1))).toBeNull();
    expect(dh1080Secret(secret, `${publicKey.slice(0, 180)}!`)).toBeNull();
    // 0 and 1 as 135 bytes: the secret would be a constant.
    expect(dh1080Secret(secret, encoded(0))).toBeNull();
    expect(dh1080Secret(secret, encoded(1))).toBeNull();
    expect(dh1080Secret(secret, encoded(2))).not.toBeNull();
  });

  it('reads the three ways CBC is asked for, and writes the suffix', () => {
    const { publicKey } = generateDh1080();
    expect(parseDh1080(`DH1080_INIT ${publicKey}`)).toEqual({
      kind: 'init',
      publicKey,
      cbc: false,
    });
    expect(parseDh1080(`DH1080_INIT ${publicKey} CBC`)?.cbc).toBe(true);
    expect(parseDh1080(`DH1080_INIT_CBC ${publicKey}`)?.cbc).toBe(true);
    expect(parseDh1080(`DH1080_FINISH_cbc ${publicKey}`)).toEqual({
      kind: 'finish',
      publicKey,
      cbc: true,
    });
    expect(parseDh1080(`DH1080_FINISH ${publicKey} `)?.kind).toBe('finish');
    expect(parseDh1080('DH1080_INIT')).toBeNull();
    expect(parseDh1080(`hello DH1080_INIT ${publicKey}`)).toBeNull();
    expect(formatDh1080('init', publicKey, true)).toBe(`DH1080_INIT ${publicKey} CBC`);
    expect(formatDh1080('finish', publicKey, false)).toBe(`DH1080_FINISH ${publicKey}`);
  });
});
