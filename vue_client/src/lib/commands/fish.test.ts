// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { parseFishCommand, withoutFishKey } from './fish.js';

describe('parseFishCommand', () => {
  it('/setkey: the key alone is this buffer’s, a name before it someone else’s', () => {
    expect(parseFishCommand('setkey', 'secret', '#here')).toEqual({
      ok: true,
      action: 'setkey',
      target: '#here',
      key: 'secret',
    });
    expect(parseFishCommand('setkey', ' bob  ecb:secret ', '#here')).toEqual({
      ok: true,
      action: 'setkey',
      target: 'bob',
      key: 'ecb:secret',
    });
    expect(parseFishCommand('setkey', '', '#here').ok).toBe(false);
    expect(parseFishCommand('setkey', 'a b c', '#here').ok).toBe(false);
    // In the server buffer there is no "this buffer" to key.
    expect(parseFishCommand('setkey', 'secret', null).ok).toBe(false);
    expect(parseFishCommand('setkey', '#chan secret', null)).toMatchObject({ target: '#chan' });
  });

  it('the others take a name, or this buffer', () => {
    for (const action of ['delkey', 'showkey', 'keyx'] as const) {
      expect(parseFishCommand(action, '', 'bob')).toEqual({ ok: true, action, target: 'bob' });
      expect(parseFishCommand(action, 'amy', 'bob')).toEqual({ ok: true, action, target: 'amy' });
      expect(parseFishCommand(action, '', null).ok).toBe(false);
      expect(parseFishCommand(action, 'a b', 'bob').ok).toBe(false);
    }
  });
});

describe('withoutFishKey', () => {
  it('drops the key from a /setkey line, and touches nothing else', () => {
    expect(withoutFishKey('/setkey secret')).toBe('/setkey ');
    expect(withoutFishKey('/SETKEY #chan cbc:secret ')).toBe('/SETKEY #chan ');
    expect(withoutFishKey('/setkey')).toBe('/setkey');
    // A key with spaces is refused, and still was typed: none of it is kept.
    expect(withoutFishKey('/setkey #chan my secret key')).toBe('/setkey ');
    // Half typed, as a draft is.
    expect(withoutFishKey('/setkey #chan hunt')).toBe('/setkey #chan ');
    expect(withoutFishKey('/setkey hunt')).toBe('/setkey ');
    expect(withoutFishKey('/delkey #chan')).toBe('/delkey #chan');
    expect(withoutFishKey('how do I /setkey secret')).toBe('how do I /setkey secret');
  });
});
