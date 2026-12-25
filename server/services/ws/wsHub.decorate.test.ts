// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `notify` is the single alert gate: matched/dm/notifyAlways with the
// ignore/mute veto folded in (#359). Hide-level and NONOTIFY rules clear it;
// NOHIGHLIGHT is display-only and does not.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb } from '../../test-utils/testApp.js';
import type { MessageEvent } from '../../db/messages.js';

const testDb = setupTestDb('wshub-decorate');

let decorateMessage: typeof import('./wsHub.js').decorateMessage;
let ignoreRulesService: typeof import('../rules/ignoreRulesService.js').default;
let setChannelNotifyAlways: typeof import('../../db/channelNotify.js').setChannelNotifyAlways;

let userId: number;
let networkId: number;

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');
  ({ setChannelNotifyAlways } = await import('../../db/channelNotify.js'));
  ignoreRulesService = (await import('../rules/ignoreRulesService.js')).default;
  ({ decorateMessage } = await import('./wsHub.js'));

  userId = createUser('decorateuser').id;
  networkId = createNetwork(userId, {
    name: 'libera',
    host: 'irc.example',
    port: 6697,
    tls: true,
    nick: 'decorateuser',
  })!.id;
  // Notify flags are keyed by buffer_id, so the buffer must be registered.
  const { ensureExists } = await import('../../db/buffers.js');
  ensureExists(userId, networkId, '#lurker');
});

afterAll(() => {
  testDb.cleanup();
});

beforeEach(() => {
  for (const rule of ignoreRulesService.list(userId, networkId)) {
    ignoreRulesService.removeById(userId, networkId, rule.id);
  }
  for (const rule of ignoreRulesService.listGlobal(userId)) {
    ignoreRulesService.removeById(userId, null, rule.id);
  }
  setChannelNotifyAlways(userId, networkId, '#lurker', false);
});

// A non-channel target on a 'message' makes decorateMessage derive dm, hence notify.
function ev(overrides: Partial<MessageEvent> = {}): MessageEvent {
  return {
    id: 1,
    networkId,
    target: 'bob',
    time: new Date().toISOString(),
    type: 'message',
    nick: 'bob',
    text: 'ping',
    kind: null,
    self: false,
    userhost: 'bob!bob@example.host',
    alt: false,
    matched: false,
    matchedRuleId: null,
    fromIgnored: false,
    mirrored: false,
    ...overrides,
  };
}

function addSenderRule(levels: string[]): void {
  ignoreRulesService.add(userId, networkId, {
    mask: 'bob!*@*',
    channels: null,
    pattern: null,
    patternKind: 'substr',
    levels,
    isExcept: false,
    expiresAt: null,
  });
}

// The null-mask, channel-scoped rule the notify ladder writes to mute #lurker.
function addChannelMute(levels: string[]): void {
  ignoreRulesService.add(userId, networkId, {
    mask: null,
    channels: ['#lurker'],
    pattern: null,
    patternKind: 'substr',
    levels,
    isExcept: false,
    expiresAt: null,
  });
}

describe('decorateMessage notify fold', () => {
  it('sets notify on a DM when nothing suppresses it', () => {
    const d = decorateMessage(userId, ev());
    expect(d.dm).toBe(true);
    expect(d.notify).toBe(true);
  });

  it('a NONOTIFY rule clears notify while the raw signals still ride the wire', () => {
    addSenderRule(['NONOTIFY']);
    const d = decorateMessage(userId, ev());
    expect(d.notify).toBe(false);
    expect(d.dm).toBe(true);
  });

  it('a replayed line (a history backfill, #1283) is never a notification', () => {
    const d = decorateMessage(userId, ev({ replay: true }));
    expect(d.notify).toBe(false);
    // Still a DM for unread, highlight styling and the badge.
    expect(d.dm).toBe(true);
  });

  it('a hide-level rule clears notify', () => {
    addSenderRule(['ALL']);
    expect(decorateMessage(userId, ev()).notify).toBe(false);
  });

  it('a NOHIGHLIGHT rule does NOT clear notify (display-only, matches push)', () => {
    // NOHIGHLIGHT means "don't light it up", not "don't tell me" (#359).
    // Catches the levels being conflated, which would silence a de-highlighted DM.
    addSenderRule(['NOHIGHLIGHT']);
    expect(decorateMessage(userId, ev()).notify).toBe(true);
  });

  it('a muted channel forces notify:false on a highlight while matched stays true', () => {
    // matched is stamped at insert time and rides in on the event.
    addChannelMute(['NOUNREAD', 'NONOTIFY']);
    const d = decorateMessage(
      userId,
      ev({
        target: '#lurker',
        nick: 'carol',
        userhost: 'carol!c@h',
        matched: true,
        matchedRuleId: 7,
      }),
    );
    expect(d.matched).toBe(true);
    expect(d.notify).toBe(false);
  });

  it('a NONOTIFY mute wins even in a notify-always channel', () => {
    setChannelNotifyAlways(userId, networkId, '#lurker', true);
    addChannelMute(['NONOTIFY']);
    const d = decorateMessage(
      userId,
      ev({ target: '#lurker', nick: 'carol', userhost: 'carol!c@h' }),
    );
    expect(d.notifyAlways).toBe(true);
    expect(d.notify).toBe(false);
  });
});

// decorateMessage sees every event a connection publishes (nicklist, typing,
// mode sync), so notify-always needs a type gate. Push composes the nick-less
// ones as "someone in #channel" with an empty body.
describe('decorateMessage notify-always is conversation-only (#965)', () => {
  const chan = (overrides: Partial<MessageEvent> = {}) =>
    ev({ target: '#lurker', nick: 'carol', userhost: 'carol!c@h', ...overrides });

  beforeEach(() => {
    setChannelNotifyAlways(userId, networkId, '#lurker', true);
  });

  it.each(['message', 'action', 'notice'])('notifies on a %s', (type) => {
    const d = decorateMessage(userId, chan({ type }));
    expect(d.notifyAlways).toBe(true);
    expect(d.notify).toBe(true);
  });

  // Nick-less control events. The gate is an allow-list, so this list need not
  // be exhaustive; each type here is a real publish site that reached push.
  it.each([
    'names',
    'member-update',
    'channel-joined',
    'channel-parted',
    'channel-modes',
    'channel-topic',
    'join-error',
    'typing',
    'error',
    'e2e',
    'ctcp',
  ])('does not notify on a %s', (type) => {
    const d = decorateMessage(userId, chan({ type, nick: null, text: null }));
    expect(d.notifyAlways).toBe(false);
    expect(d.notify).toBe(false);
  });

  // Persisted lifecycle rows carry a nick, so the rule is "conversation", not
  // "has a sender". A kick or a topic change is quiet too, deliberately.
  it.each(['join', 'part', 'quit', 'nick', 'mode', 'topic', 'kick', 'invite'])(
    'does not notify on a %s even though it has a sender',
    (type) => {
      const d = decorateMessage(userId, chan({ type, text: 'whatever' }));
      expect(d.nick).toBe('carol');
      expect(d.notifyAlways).toBe(false);
      expect(d.notify).toBe(false);
    },
  );

  it('leaves a DM and a highlight alone', () => {
    // Both paths are type-limited upstream (DM_ELIGIBLE_TYPES, matchEvent's
    // eligible types), so the gate must be a no-op for them. The bell is off,
    // so the highlight carries the notify alone.
    setChannelNotifyAlways(userId, networkId, '#lurker', false);
    expect(decorateMessage(userId, ev()).notify).toBe(true);
    expect(decorateMessage(userId, chan({ matched: true, matchedRuleId: 3 })).notify).toBe(true);
  });
});

// A kick of the user is not conversation, so it sits beside the
// COUNTABLE_TYPES gate and fires with the bell off.
describe('decorateMessage kick-of-us signal (#968)', () => {
  const kick = (overrides: Partial<MessageEvent> = {}) =>
    ev({
      target: '#lurker',
      type: 'kick',
      nick: 'carol',
      userhost: 'carol!c@h',
      kicked: 'decorateuser',
      selfKicked: true,
      text: 'read the topic',
      ...overrides,
    });

  it('notifies with the bell OFF', () => {
    const d = decorateMessage(userId, kick());
    expect(d.notifyAlways).toBe(false);
    expect(d.selfKicked).toBe(true);
    expect(d.notify).toBe(true);
  });

  it('stays quiet for a kick of someone else', () => {
    const d = decorateMessage(userId, kick({ kicked: 'bob', selfKicked: undefined }));
    expect(d.selfKicked).toBeUndefined();
    expect(d.notify).toBe(false);
  });

  it('overwrites a stray flag on a non-kick rather than passing it through', () => {
    // maybePush reads the decorated row, not the raw event, so the decorated
    // row must drop the flag.
    const d = decorateMessage(userId, kick({ type: 'part' }));
    expect(d.selfKicked).toBeUndefined();
    expect(d.notify).toBe(false);
  });

  it('costs nothing on the wire for the rows it does not apply to', () => {
    // Asserted on the serialized form: `undefined` drops out of JSON.stringify
    // where `false` would not, and a snapshot ships ~200 rows per buffer.
    const line = JSON.parse(JSON.stringify(decorateMessage(userId, ev())));
    expect(line).not.toHaveProperty('selfKicked');
    const stray = JSON.parse(
      JSON.stringify(decorateMessage(userId, kick({ type: 'message', selfKicked: true }))),
    );
    expect(stray).not.toHaveProperty('selfKicked');
    expect(JSON.parse(JSON.stringify(decorateMessage(userId, kick())))).toHaveProperty(
      'selfKicked',
      true,
    );
  });

  it('a NONOTIFY mute on the channel still wins', () => {
    // Deliberate: `notify` stays the one gate with no per-signal exception,
    // and the settings copy says the same.
    addChannelMute(['NONOTIFY']);
    const d = decorateMessage(userId, kick());
    expect(d.selfKicked).toBe(true);
    expect(d.notify).toBe(false);
  });
});
