// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from 'vitest';
import { relayedBy } from './relayMsg.js';

describe('relayedBy', () => {
  const tag = { 'draft/relaymsg': 'bridge' };

  it('splits a relayed nick at its separator and names the bot', () => {
    expect(relayedBy('alice/web', tag, '/')).toEqual({
      bot: 'bridge',
      nick: 'alice',
      source: 'web',
    });
  });

  it('reads the tag under its ratified name too', () => {
    expect(relayedBy('alice/web', { relaymsg: 'bridge' }, '/')?.bot).toBe('bridge');
  });

  it('splits at the first separator, so a source may hold one', () => {
    expect(relayedBy('alice/discord/guild', tag, '/')).toMatchObject({
      nick: 'alice',
      source: 'discord/guild',
    });
  });

  it('uses the separators the network reserves', () => {
    expect(relayedBy('alice|web', tag, '|/')).toMatchObject({ nick: 'alice', source: 'web' });
    expect(relayedBy('alice|web', tag, '/')).toBeNull();
  });

  // A network that reserved no separator has not said a `/` nick is relayed.
  it('reads nothing into a nick where the network named no separators', () => {
    expect(relayedBy('alice/web', tag, '')).toBeNull();
    expect(relayedBy('alice/web', tag)).toBeNull();
    expect(relayedBy('alice/web', tag, null)).toBeNull();
  });

  it('is nothing without the tag, or without a name on both sides', () => {
    expect(relayedBy('alice/web', {}, '/')).toBeNull();
    expect(relayedBy('alice/web', undefined, '/')).toBeNull();
    expect(relayedBy('alice/web', { 'draft/relaymsg': '' }, '/')).toBeNull();
    expect(relayedBy('alice', tag, '/')).toBeNull();
    expect(relayedBy('/web', tag, '/')).toBeNull();
    expect(relayedBy('alice/', tag, '/')).toBeNull();
    expect(relayedBy(null, tag, '/')).toBeNull();
  });
});
