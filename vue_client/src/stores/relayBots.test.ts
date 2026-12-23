// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// relayBots.unwrap: a line from a marked relay bot as the speaker inside its
// envelope — what the timeline's rows (#277, #801) and a reply's quote (#996)
// both read relayed lines through.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useRelayBotsStore } from './relayBots.js';
import { useNetworksStore } from './networks.js';
import { socketSend } from '../composables/useSocket.js';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

const msg = (nick: string, text: string, over: Record<string, unknown> = {}) => ({
  type: 'message',
  nick,
  text,
  self: false,
  ...over,
});

function mark(networkId: number, nick: string, pattern = '', source = '') {
  useRelayBotsStore().byKey[`${networkId}::${nick.toLowerCase()}`] = { nick, pattern, source };
}

describe('relayBots.unwrap', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('leaves a line from a nick that isn’t marked alone', () => {
    expect(useRelayBotsStore().unwrap(1, msg('bridgebot', '<alice> hi'))).toBeNull();
  });

  it('reads a marked bot’s envelope, case-insensitively and per network', () => {
    mark(1, 'BridgeBot');
    const relay = useRelayBotsStore();
    expect(relay.unwrap(1, msg('bridgebot', '[Discord] <alice> hi'))).toEqual({
      source: 'Discord',
      nick: 'alice',
      text: 'hi',
    });
    expect(relay.unwrap(2, msg('bridgebot', '<alice> hi'))).toBeNull();
    // Its own voice, not an envelope.
    expect(relay.unwrap(1, msg('bridgebot', 'reconnected to Discord'))).toBeNull();
  });

  // A notice keeps its own rendering, and your own line is never someone
  // else's envelope.
  it('reads only a message or /me from someone else', () => {
    mark(1, 'bridgebot');
    mark(1, 'me');
    const relay = useRelayBotsStore();
    expect(relay.unwrap(1, msg('bridgebot', '<alice> hi', { type: 'notice' }))).toBeNull();
    expect(relay.unwrap(1, msg('me', '<alice> hi', { self: true }))).toBeNull();
    expect(relay.unwrap(null, msg('bridgebot', '<alice> hi'))).toBeNull();
    expect(relay.unwrap(1, msg('bridgebot', '<alice> hi'))).not.toBeNull();
  });

  it('reads a relayed /me, sent as an action or spelled out in a message (#1684)', () => {
    mark(1, 'bridgebot');
    mark(1, 'tg', 'tg: {nick}: {message}');
    const relay = useRelayBotsStore();
    // A real action with the usual envelope inside (matterbridge).
    expect(
      relay.unwrap(1, msg('bridgebot', '[Discord] <alice> waves', { type: 'action' })),
    ).toEqual({ source: 'Discord', nick: 'alice', text: 'waves', action: true });
    // Spelled out in a message (PyLink, Limnoria).
    expect(relay.unwrap(1, msg('bridgebot', '[rizon] * alice waves'))).toEqual({
      source: 'rizon',
      nick: 'alice',
      text: 'waves',
      action: true,
    });
    // The bot's own /me is no envelope, and speech stays speech.
    expect(relay.unwrap(1, msg('bridgebot', 'reconnects', { type: 'action' }))).toBeNull();
    expect(relay.unwrap(1, msg('bridgebot', '<alice> hi'))?.action).toBeUndefined();
    // A bot with its own speech template still spells a /me the common way.
    expect(relay.unwrap(1, msg('tg', '* alice waves'))).toMatchObject({
      nick: 'alice',
      action: true,
    });
    expect(relay.unwrap(1, msg('tg', 'tg: alice: hi'))?.action).toBeUndefined();
  });

  // IRCv3 draft/relaymsg (#1700): the server stored who spoke and through
  // which bot. No mark, no envelope.
  it('reads a RELAYMSG line from what the server stored with it', () => {
    const relay = useRelayBotsStore();
    const by = { bot: 'bridge', nick: 'alice', source: 'web' };
    expect(relay.unwrap(1, msg('alice/web', '<bob> said this', { relay: by }))).toEqual({
      source: 'web',
      nick: 'alice',
      // Whole: a quoted `<bob>` in it is alice's words, not a second relay.
      text: '<bob> said this',
      bot: 'bridge',
    });
    expect(relay.unwrap(1, msg('alice/web', 'waves', { type: 'action', relay: by }))).toEqual({
      source: 'web',
      nick: 'alice',
      text: 'waves',
      bot: 'bridge',
      action: true,
    });
    // Not a notice, not your own line, and not a `relay` that isn't one.
    expect(relay.unwrap(1, msg('alice/web', 'hi', { type: 'notice', relay: by }))).toBeNull();
    expect(relay.unwrap(1, msg('alice/web', 'hi', { self: true, relay: by }))).toBeNull();
    expect(relay.unwrap(1, msg('alice/web', 'hi', { relay: { bot: 'bridge' } }))).toBeNull();
    expect(relay.unwrap(1, msg('alice/web', 'hi', { relay: 'bridge' }))).toBeNull();
  });

  it('uses the bot’s own template', () => {
    mark(1, 'tg', '{nick}: {message}');
    expect(useRelayBotsStore().unwrap(1, msg('tg', 'alice: hi'))).toMatchObject({
      nick: 'alice',
      text: 'hi',
    });
  });

  // #1620: a bot whose format names no platform takes the source its mark sets.
  it('labels a sourceless envelope with the mark’s fixed source', () => {
    mark(1, 'webbot', '[{nick}]: {message}', 'WEB');
    expect(useRelayBotsStore().unwrap(1, msg('webbot', '[alice]: hi'))).toEqual({
      source: 'WEB',
      nick: 'alice',
      text: 'hi',
    });
  });

  it('carries the source through a snapshot and an update, and lists it', () => {
    const relay = useRelayBotsStore();
    relay.applySnapshot([
      {
        networkId: 1,
        relayBots: [{ nick: 'a', pattern: '', source: 'WEB', continuationBytes: 240 }],
      },
    ]);
    relay.applyUpdate(1, 'b', true, '<{nick}> {message}', 'tg', 200);
    // A server that predates the field sends none.
    relay.applyUpdate(1, 'c', true, '');
    expect(relay.listForNetwork(1)).toEqual([
      { nick: 'a', pattern: '', source: 'WEB', continuationBytes: 240 },
      { nick: 'b', pattern: '<{nick}> {message}', source: 'tg', continuationBytes: 200 },
      { nick: 'c', pattern: '', source: '', continuationBytes: 0 },
    ]);
  });

  // #801: a relay of a relay lands on the person, but only through hops that
  // are themselves marked — an unmarked inner `<nick>` is someone quoting.
  it('follows a chain through marked hops only', () => {
    mark(1, 'nR');
    mark(1, '|');
    const relay = useRelayBotsStore();
    expect(
      relay.unwrap(1, msg('nR', '[IRC-nERDs] <|> <yrdsb[m]/OFTC> is there a discord')),
    ).toEqual({
      source: 'IRC-nERDs',
      nick: 'yrdsb[m]/OFTC',
      text: 'is there a discord',
    });
    expect(relay.unwrap(1, msg('nR', '<carol> <dave> was quoted'))).toEqual({
      source: null,
      nick: 'carol',
      text: '<dave> was quoted',
    });
  });

  // A nick is one nick by the network's casemapping, not by its letters alone.
  describe('on an rfc1459 network', () => {
    beforeEach(() => {
      useNetworksStore().applySnapshot([{ networkId: 1, channels: [] }]);
      mark(1, 'Bridge[m]', '', 'WEB');
    });

    it('knows a marked bot under its other spelling, once the mapping is in', () => {
      const relay = useRelayBotsStore();
      expect(relay.isRelay(1, 'bridge{m}')).toBe(false);
      expect(relay.isRelay(1, 'BRIDGE[M]')).toBe(true);
      useNetworksStore().applyCasemapping({ networkId: 1, casemapping: 'rfc1459' });
      expect(relay.isRelay(1, 'bridge{m}')).toBe(true);
      expect(relay.unwrap(1, msg('bridge{m}', '<alice> hi'))).toEqual({
        source: 'WEB',
        nick: 'alice',
        text: 'hi',
      });
      // Another network folds its own way.
      expect(relay.isRelay(2, 'bridge{m}')).toBe(false);
    });

    it('keeps two marks that fold onto one nick apart', () => {
      useNetworksStore().applyCasemapping({ networkId: 1, casemapping: 'rfc1459' });
      mark(1, 'bridge{m}', '', 'tg');
      const relay = useRelayBotsStore();
      expect(relay.markOf(1, 'Bridge[m]')?.source).toBe('WEB');
      expect(relay.markOf(1, 'bridge{m}')?.source).toBe('tg');
    });

    it('sends a marked nick as the server stores it', () => {
      useNetworksStore().applyCasemapping({ networkId: 1, casemapping: 'rfc1459' });
      const relay = useRelayBotsStore();
      vi.mocked(socketSend).mockClear();
      relay.setRelay(1, 'bridge{m}', false);
      relay.setRelay(1, 'newbot', true, { pattern: '', source: 'tg' });
      relay.setRelay(1, 'bridge{m}', true, { continuationBytes: 200 });
      expect(vi.mocked(socketSend).mock.calls.map((c) => c[0])).toEqual([
        { type: 'set-relay-bot', networkId: 1, nick: 'Bridge[m]', marked: false, pattern: '' },
        {
          type: 'set-relay-bot',
          networkId: 1,
          nick: 'newbot',
          marked: true,
          pattern: '',
          source: 'tg',
        },
        {
          type: 'set-relay-bot',
          networkId: 1,
          nick: 'Bridge[m]',
          marked: true,
          continuationBytes: 200,
        },
      ]);
    });
  });

  it('says whether the mark went out', () => {
    const relay = useRelayBotsStore();
    expect(relay.setRelay(1, 'bot', true)).toBe(true);
    vi.mocked(socketSend).mockReturnValueOnce(false);
    expect(relay.setRelay(1, 'bot', true)).toBe(false);
    expect(relay.setRelay(1, '', true)).toBe(false);
  });
});
