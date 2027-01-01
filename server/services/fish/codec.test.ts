// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  decryptFish,
  encryptFish,
  fishBody,
  fishLineLength,
  maxFishPlainBytes,
  parseFishKey,
} from './codec.js';
import { Blowfish } from './blowfish.js';

describe('parseFishKey', () => {
  it('takes a bare key as CBC, and the prefix every client reads', () => {
    expect(parseFishKey('secret')).toEqual({ ok: true, key: 'secret', mode: 'cbc' });
    expect(parseFishKey('ecb:secret')).toEqual({ ok: true, key: 'secret', mode: 'ecb' });
    expect(parseFishKey('CBC:secret')).toEqual({ ok: true, key: 'secret', mode: 'cbc' });
    // Only a leading prefix is one.
    expect(parseFishKey('my:ecb:key')).toEqual({ ok: true, key: 'my:ecb:key', mode: 'cbc' });
  });

  it('refuses what Blowfish has no key for', () => {
    expect(parseFishKey('')).toMatchObject({ ok: false });
    expect(parseFishKey('ecb:')).toMatchObject({ ok: false });
    expect(parseFishKey('a'.repeat(56))).toMatchObject({ ok: true });
    expect(parseFishKey('a'.repeat(57))).toMatchObject({ ok: false });
    // Bytes, not characters.
    expect(parseFishKey('é'.repeat(28))).toMatchObject({ ok: true });
    expect(parseFishKey('é'.repeat(29))).toMatchObject({ ok: false });
    expect(parseFishKey('two words')).toMatchObject({ ok: false });
  });
});

describe('fishBody', () => {
  it('reads both prefixes, and nothing else', () => {
    expect(fishBody('+OK abc')).toBe('abc');
    expect(fishBody('mcps abc')).toBe('abc');
    expect(fishBody('+OK ')).toBeNull();
    expect(fishBody('+ok abc')).toBeNull();
    expect(fishBody('hello +OK abc')).toBeNull();
  });
});

describe('ECB', () => {
  it('writes FiSH’s own base64: 12 characters a block, right word first', () => {
    // Encoded by hand per the reference (hexchat fishlim, fish_base64_encode):
    // six low-first sextets of the right word, then of the left.
    const key = 'key';
    const cipher = new Blowfish(Buffer.from(key)).ecb(Buffer.from('hello\0\0\0'), false);
    const word = (o: number) =>
      ((cipher[o]! << 24) | (cipher[o + 1]! << 16) | (cipher[o + 2]! << 8) | cipher[o + 3]!) >>> 0;
    const alphabet = './0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let want = '';
    for (const w of [word(4), word(0)]) {
      for (let i = 0; i < 6; i++) want += alphabet[(w >>> (i * 6)) & 0x3f];
    }
    expect(encryptFish(key, 'ecb', 'hello')).toBe(`+OK ${want}`);
  });

  it('round-trips, every length across a block boundary', () => {
    for (let n = 1; n <= 40; n++) {
      const text = 'x'.repeat(n);
      const line = encryptFish('some key', 'ecb', text);
      expect(line.length).toBe(fishLineLength('ecb', n));
      expect(decryptFish('some key', fishBody(line)!)).toEqual({ text, mode: 'ecb' });
    }
  });

  it('refuses a line that was cut, or is not FiSH’s alphabet', () => {
    const body = fishBody(encryptFish('k', 'ecb', 'a longer line of text'))!;
    expect(decryptFish('k', body.slice(0, -1))).toBeNull();
    expect(decryptFish('k', `${body.slice(0, -1)}=`)).toBeNull();
    expect(decryptFish('k', '')).toBeNull();
  });
});

describe('CBC', () => {
  it('is `*`, then base64 of the IV and the ciphertext', () => {
    const iv = Buffer.from('0102030405060708', 'hex');
    const line = encryptFish('key', 'cbc', 'hello', iv);
    expect(line.startsWith('+OK *')).toBe(true);
    const raw = Buffer.from(line.slice(5), 'base64');
    expect(raw.subarray(0, 8)).toEqual(iv);
    expect(raw.length).toBe(16);
    expect(line.length).toBe(fishLineLength('cbc', 5));
  });

  it('round-trips, and no two lines of one text are alike', () => {
    for (let n = 1; n <= 40; n++) {
      const text = 'y'.repeat(n);
      const line = encryptFish('some key', 'cbc', text);
      expect(line.length).toBe(fishLineLength('cbc', n));
      expect(decryptFish('some key', fishBody(line)!)).toEqual({ text, mode: 'cbc' });
    }
    expect(encryptFish('k', 'cbc', 'same')).not.toBe(encryptFish('k', 'cbc', 'same'));
  });

  it('reads Mircryption’s form: a random block encrypted under a zero IV', () => {
    // What ZNC, KVIrc and Quassel send. The first block decrypts to noise
    // either way and is dropped.
    const bf = new Blowfish(Buffer.from('key'));
    const plain = Buffer.concat([Buffer.from('RANDOM!!'), Buffer.from('hi there\0\0\0\0\0\0\0\0')]);
    const body = `*${Buffer.from(bf.cbcEncrypt(plain, new Uint8Array(8))).toString('base64')}`;
    expect(decryptFish('key', body)).toEqual({ text: 'hi there', mode: 'cbc' });
  });

  it('refuses a line that was cut', () => {
    const body = fishBody(encryptFish('k', 'cbc', 'a longer line of text'))!;
    expect(decryptFish('k', body.slice(0, -4))).toBeNull();
    expect(decryptFish('k', '*')).toBeNull();
    expect(decryptFish('k', '*not base64!')).toBeNull();
  });
});

describe('what comes out', () => {
  it('is read by the line, not by the key’s mode', () => {
    const ecb = fishBody(encryptFish('k', 'ecb', 'old client'))!;
    const cbc = fishBody(encryptFish('k', 'cbc', 'new client'))!;
    expect(decryptFish('k', ecb)).toEqual({ text: 'old client', mode: 'ecb' });
    expect(decryptFish('k', cbc)).toEqual({ text: 'new client', mode: 'cbc' });
  });

  it('keeps UTF-8, reads an old client’s Latin-1, and never a line break', () => {
    for (const mode of ['ecb', 'cbc'] as const) {
      const text = 'héllo wörld ✓ 日本語';
      expect(decryptFish('k', fishBody(encryptFish('k', mode, text))!)?.text).toBe(text);
    }
    const bf = new Blowfish(Buffer.from('k'));
    const latin1 = Buffer.from('caf\xe9\r\nPRIVMSG\0\0\0', 'latin1');
    const body = `*${Buffer.concat([Buffer.alloc(8), bf.cbcEncrypt(latin1, new Uint8Array(8))]).toString('base64')}`;
    expect(decryptFish('k', body)?.text).toBe('café  PRIVMSG');
  });

  // #1755: a bot padding as PKCS#7 does, n bytes of value n, where FiSH writes zeros.
  describe('from a sender that pads as PKCS#7', () => {
    // A text that fills its blocks gets no zeros from encryptFish, so the
    // padding written here is the line's own.
    const pkcs = (text: string) => {
      const n = 8 - (Buffer.byteLength(text, 'utf8') % 8);
      return text + String.fromCharCode(n).repeat(n);
    };
    const read = (mode: 'ecb' | 'cbc', plain: string) =>
      decryptFish('secret', fishBody(encryptFish('secret', mode, plain))!)?.text;

    it('drops the padding, at every length of it, in both modes', () => {
      for (const mode of ['ecb', 'cbc'] as const) {
        for (let len = 0; len <= 17; len++) {
          const text = 'Logged in as: bob'.slice(0, len);
          expect(read(mode, pkcs(text))).toBe(text);
        }
      }
    });

    it('leaves what only looks like it', () => {
      // Zero padded: the NUL ends the text, whatever follows.
      const bf = new Blowfish(Buffer.from('secret'));
      const zeroed = Uint8Array.from([0x68, 0x69, 0, 0, 0, 0, 2, 2]);
      const body = `*${Buffer.concat([Buffer.alloc(8), bf.cbcEncrypt(zeroed, new Uint8Array(8))]).toString('base64')}`;
      expect(decryptFish('secret', body)?.text).toBe('hi');
      // The wrong count of a byte.
      expect(read('cbc', 'abcdef\x05\x05')).toBe('abcdef\x05\x05');
      // A byte no block is long enough for.
      expect(read('cbc', 'abcdefg\x0f')).toBe('abcdefg\x0f');
      // A CTCP filling its blocks keeps its closing byte.
      expect(read('cbc', '\x01PING 1\x01')).toBe('\x01PING 1\x01');
      // So does one after other text.
      expect(read('cbc', 'hi\x01PING\x01')).toBe('hi\x01PING\x01');
      // One byte of padding after it is still padding.
      expect(read('cbc', '\x01ACTION waves!\x01\x01')).toBe('\x01ACTION waves!\x01');
    });
  });

  it('is noise under the wrong key, not an error', () => {
    const body = fishBody(encryptFish('right', 'ecb', 'the plain text'))!;
    const wrong = decryptFish('wrong', body);
    expect(wrong).not.toBeNull();
    expect(wrong!.text).not.toBe('the plain text');
  });
});

describe('maxFishPlainBytes', () => {
  it('is the most text whose line fits, to the block', () => {
    for (const mode of ['ecb', 'cbc'] as const) {
      for (let budget = 0; budget <= 460; budget++) {
        const n = maxFishPlainBytes(mode, budget);
        expect(n % 8).toBe(0);
        // Nothing fits: 0, whose own line (one block) is over the budget.
        expect(n === 0 || fishLineLength(mode, n) <= budget).toBe(true);
        expect(fishLineLength(mode, n + 1)).toBeGreaterThan(budget);
      }
    }
    expect(maxFishPlainBytes('ecb', 16)).toBe(8);
    expect(maxFishPlainBytes('ecb', 15)).toBe(0);
  });
});
