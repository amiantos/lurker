// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'node:vm';
import { fileURLToPath } from 'url';
import {
  clampPushText,
  composeNotification,
  MAX_PUSH_TEXT_BYTES,
  type PushPayload,
} from './notificationContent.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SW_PATH = path.resolve(here, '../../../vue_client/public/sw.js');

function payload(over: Partial<PushPayload> = {}): PushPayload {
  return {
    kind: 'dm',
    networkId: 7,
    networkName: 'Libera',
    target: 'bob',
    nick: 'bob',
    text: 'hey there',
    ...over,
  };
}

describe('composeNotification', () => {
  it('titles a DM with the sender and network', () => {
    // The target would only repeat the nick, so it's left out.
    expect(composeNotification(payload())).toEqual({
      title: 'bob (Libera)',
      body: 'hey there',
      tag: '7::bob',
    });
  });

  it('titles a channel highlight with the sender and where it happened', () => {
    expect(composeNotification(payload({ kind: 'highlight', target: '#lurker' }))).toMatchObject({
      title: 'bob in #lurker',
      tag: '7::#lurker',
    });
  });

  it('titles a notify_always line the same as a highlight', () => {
    expect(composeNotification(payload({ kind: 'always_notify', target: '#lurker' })).title).toBe(
      'bob in #lurker',
    );
  });

  it('titles a friend-online transition with the nick (displayName == target now)', () => {
    expect(
      composeNotification(
        payload({ kind: 'friend_online', target: 'nostimo', displayName: 'nostimo', text: null }),
      ),
    ).toMatchObject({
      title: 'nostimo came online (Libera)',
      body: '',
    });
  });

  it('keeps the legacy displayName branch byte-compatible (crafted/stale payloads)', () => {
    // A cached sw.js still composes these shapes, so the output has to match it.
    expect(
      composeNotification(
        payload({ kind: 'friend_online', target: 'nostimo', displayName: 'Amiantos' }),
      ).title,
    ).toBe('Amiantos came online (as nostimo · Libera)');
    expect(
      composeNotification(payload({ kind: 'friend_online', displayName: null, target: '' })).title,
    ).toBe('A friend came online (Libera)');
  });

  it('falls back when a nick is missing', () => {
    expect(composeNotification(payload({ nick: null })).title).toBe('someone (Libera)');
    // The channel branch's fallback is a separate expression.
    expect(
      composeNotification(payload({ kind: 'highlight', target: '#lurker', nick: null })).title,
    ).toBe('someone in #lurker');
  });

  it('titles a kick with the kicker, the channel and the network (#968)', () => {
    expect(
      composeNotification(
        payload({ kind: 'kicked', target: '#lurker', nick: 'bob', text: 'read the topic' }),
      ),
    ).toEqual({
      title: 'bob kicked you from #lurker (Libera)',
      body: 'read the topic',
      tag: '7::#lurker::kick',
    });
  });

  it('titles a server-issued kick without inventing a kicker', () => {
    // A kick with no prefix nick is the server; "someone kicked you" would read as a person.
    expect(
      composeNotification(payload({ kind: 'kicked', target: '#lurker', nick: null })).title,
    ).toBe('You were kicked from #lurker (Libera)');
    expect(
      composeNotification(
        payload({ kind: 'kicked', target: '#lurker', nick: null, networkName: '' }),
      ).title,
    ).toBe('You were kicked from #lurker');
  });

  it('a kick never shares a collapse tag with the channel it happened in', () => {
    // With a shared tag, the next line in the channel would replace the kick notification.
    const kick = composeNotification(payload({ kind: 'kicked', target: '#lurker', nick: 'bob' }));
    const line = composeNotification(payload({ kind: 'highlight', target: '#lurker' }));
    expect(kick.tag).not.toBe(line.tag);
  });

  it('strips mIRC formatting codes from the body (#606)', () => {
    // A native alert renders the body as plain text, control chars included.
    const out = composeNotification(payload({ text: '\x0304red\x03 and \x02bold\x02 text' }));
    expect(out.body).toBe('red and bold text');
  });

  it('presence pushes never share a collapse tag with the peer’s messages', () => {
    // A connection flap must not replace an unread DM alert with "came online".
    const dm = composeNotification(payload({ kind: 'dm', target: 'bob', nick: 'bob' }));
    const presence = composeNotification(
      payload({ kind: 'friend_online', target: 'bob', displayName: 'bob' }),
    );
    expect(presence.tag).not.toBe(dm.tag);
    // Repeated flaps from the same peer collapse among themselves.
    expect(
      composeNotification(payload({ kind: 'friend_online', target: 'bob', displayName: 'bob' }))
        .tag,
    ).toBe(presence.tag);
  });

  it('tags a buffer the same whatever case IRC spelled it in', () => {
    // Two spellings would be two tags: two notifications for one buffer.
    expect(composeNotification(payload({ target: 'Bob' })).tag).toBe(
      composeNotification(payload({ target: 'bob' })).tag,
    );
    expect(composeNotification(payload({ kind: 'kicked', target: '#Lurker' })).tag).toBe(
      '7::#lurker::kick',
    );
  });

  it('tags by buffer so a burst in one channel collapses', () => {
    const a = composeNotification(payload({ kind: 'highlight', target: '#lurker', text: 'one' }));
    const b = composeNotification(payload({ kind: 'highlight', target: '#lurker', text: 'two' }));
    expect(a.tag).toBe(b.tag);
    expect(composeNotification(payload({ kind: 'highlight', target: '#other' })).tag).not.toBe(
      a.tag,
    );
  });
});

describe('clampPushText', () => {
  const jsonBytes = (s: string) => Buffer.byteLength(JSON.stringify(s)) - 2;

  it('leaves text within the budget untouched', () => {
    const exact = 'a'.repeat(MAX_PUSH_TEXT_BYTES);
    expect(clampPushText('hey there')).toBe('hey there');
    expect(clampPushText(exact)).toBe(exact);
  });

  it('cuts over-budget text to the budget, ellipsis included', () => {
    const out = clampPushText('a'.repeat(MAX_PUSH_TEXT_BYTES + 1));
    expect(out.endsWith('…')).toBe(true);
    expect(jsonBytes(out)).toBe(MAX_PUSH_TEXT_BYTES);
  });

  it('measures what JSON makes of formatting codes, not the raw bytes', () => {
    // \x02 is one byte raw and six escaped: 1 KB of them is 6 KB of JSON, over
    // every transport's 4 KB cap.
    for (const text of ['\x02'.repeat(MAX_PUSH_TEXT_BYTES), '"\\'.repeat(MAX_PUSH_TEXT_BYTES)]) {
      expect(jsonBytes(clampPushText(text))).toBeLessThanOrEqual(MAX_PUSH_TEXT_BYTES);
    }
  });

  it('never splits an emoji sequence', () => {
    // A family emoji is five code points joined by ZWJs.
    const family = '👨\u200d👩\u200d👧';
    const out = clampPushText(family.repeat(MAX_PUSH_TEXT_BYTES));
    expect(jsonBytes(out)).toBeLessThanOrEqual(MAX_PUSH_TEXT_BYTES);
    expect(out.slice(0, -1)).toBe(family.repeat((out.length - 1) / family.length));
  });
});

// A service worker cached before the server composed falls back to its own copy,
// so the two must agree. sw.js is plain browser JS with no exports: it loads in a
// vm context with a stub `self`, and its top-level functions land on the global.
describe('parity with the service worker fallback', () => {
  const sandbox: Record<string, unknown> = {
    self: {
      addEventListener: () => {},
      navigator: {},
      registration: {},
      clients: {},
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SW_PATH, 'utf8'), sandbox);
  const legacyTitle = sandbox.legacyTitle as (data: unknown) => string;

  it('loaded the worker (guards against a silent no-op if sw.js moves)', () => {
    expect(typeof legacyTitle).toBe('function');
  });

  const cases: Array<[string, PushPayload]> = [
    ['dm', payload()],
    ['dm with no network name', payload({ networkName: '' })],
    ['dm with no nick', payload({ nick: null })],
    ['highlight', payload({ kind: 'highlight', target: '#lurker' })],
    ['always_notify', payload({ kind: 'always_notify', target: '#lurker' })],
    ['highlight with no target', payload({ kind: 'highlight', target: '' })],
    // The nick fallback is a separate expression per branch, so a null nick is
    // paired with each kind.
    ['highlight with no nick', payload({ kind: 'highlight', target: '#lurker', nick: null })],
    [
      'always_notify with no nick',
      payload({ kind: 'always_notify', target: '#lurker', nick: null }),
    ],
    [
      'friend_online (displayName == target, the only live shape)',
      payload({ kind: 'friend_online', target: 'nostimo', displayName: 'nostimo' }),
    ],
    [
      'friend_online under a legacy distinct display name',
      payload({ kind: 'friend_online', target: 'nostimo', displayName: 'Amiantos' }),
    ],
    [
      'friend_online with no display name',
      payload({ kind: 'friend_online', target: 'nostimo', displayName: null }),
    ],
    ['kicked', payload({ kind: 'kicked', target: '#lurker', nick: 'bob' })],
    ['kicked with no kicker', payload({ kind: 'kicked', target: '#lurker', nick: null })],
    [
      'kicked with no network',
      payload({ kind: 'kicked', target: '#lurker', nick: 'bob', networkName: '' }),
    ],
    ['kicked with no target', payload({ kind: 'kicked', target: '', nick: 'bob' })],
    [
      'friend_online with no network',
      payload({
        kind: 'friend_online',
        target: 'nostimo',
        displayName: 'nostimo',
        networkName: '',
      }),
    ],
  ];

  it.each(cases)('server and worker compose the same title: %s', (_label, p) => {
    expect(composeNotification(p).title).toBe(legacyTitle(p));
  });
});
