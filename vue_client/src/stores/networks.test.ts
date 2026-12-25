// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { canDisconnect, useNetworksStore } from './networks.js';

describe('canDisconnect — which action a network state needs', () => {
  it('offers Disconnect while a network is on the wire', () => {
    expect(canDisconnect('connected')).toBe(true);
  });

  // #785: the retry ladder is unbounded and Reconnect starts a fresh one, so
  // Disconnect is the only way to stop it.
  it('offers Disconnect during a reconnect backoff, which is what stops the loop', () => {
    expect(canDisconnect('reconnecting')).toBe(true);
  });

  // 'connecting' is set when the socket opens, inside a double-click of Reconnect:
  // a Disconnect there would tear down the connection just requested.
  it('offers Reconnect during a connect, so an impatient double-click is idempotent', () => {
    expect(canDisconnect('connecting')).toBe(false);
  });

  it('offers Reconnect once the network is actually down', () => {
    expect(canDisconnect('disconnected')).toBe(false);
  });

  it('offers Reconnect for an unknown state', () => {
    expect(canDisconnect(undefined)).toBe(false);
    expect(canDisconnect(null)).toBe(false);
    expect(canDisconnect('')).toBe(false);
  });
});

// peerFor synthesizes 'offline' for any nick on a down network, but a DCC chat
// socket is peer-to-peer and keeps working while IRC is down.
describe('peerFor — a DCC chat target has no presence', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function store(state: string) {
    const s = useNetworksStore();
    s.states[1] = { state } as never;
    return s;
  }

  it('reports no presence for a =nick target on a disconnected network', () => {
    expect(store('disconnected').peerFor(1, '=ami|shellter')).toBeNull();
  });

  it('reports no presence for a =nick target on a connected one either', () => {
    expect(store('connected').peerFor(1, '=bob')).toBeNull();
  });

  it('still reports a real DM peer offline while the network is down', () => {
    expect(store('disconnected').peerFor(1, 'bob')).toMatchObject({ state: 'offline' });
  });
});

// DCC chat over TLS (#1157).
describe('DCC chat state — secure sessions', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('marks a secure session live and secure, and a plain one live only', () => {
    const s = useNetworksStore();
    s.applyDccChatState(1, 'bob', true, true);
    s.applyDccChatState(1, 'alice', true);
    expect(s.isDccChatLive(1, '=bob')).toBe(true);
    expect(s.isDccChatSecure(1, '=bob')).toBe(true);
    expect(s.isDccChatLive(1, '=alice')).toBe(true);
    expect(s.isDccChatSecure(1, '=alice')).toBe(false);
  });

  // The memory of a session's kind outlives it, so the "not connected" line can
  // suggest the same kind again.
  it('remembers an ended session was secure, until a plain one replaces it', () => {
    const s = useNetworksStore();
    s.applyDccChatState(1, 'bob', true, true);
    s.applyDccChatState(1, 'Bob', false, true);
    expect(s.states[1]!.dccChats).toEqual([]);
    expect(s.isDccChatSecure(1, '=bob')).toBe(false);
    expect(s.wasDccChatSecure(1, '=bob')).toBe(true);
    s.applyDccChatState(1, 'bob', true);
    expect(s.wasDccChatSecure(1, '=bob')).toBe(false);
  });

  // A snapshot lists only live secure sessions and replaces the state, so the
  // memory of an ended one has to be carried over.
  it('keeps the memory across a snapshot, unless it shows a plain session now', () => {
    const s = useNetworksStore();
    s.applyDccChatState(1, 'bob', true, true);
    s.applyDccChatState(1, 'bob', false, true);
    s.applySnapshot([{ networkId: 1, channels: [], dccChats: [], dccSecureChats: [] }]);
    expect(s.wasDccChatSecure(1, '=bob')).toBe(true);
    s.applySnapshot([{ networkId: 1, channels: [], dccChats: ['bob'], dccSecureChats: [] }]);
    expect(s.wasDccChatSecure(1, '=bob')).toBe(false);
    // A live secure one in the snapshot is not listed twice.
    s.applyDccChatState(1, 'bob', false, true);
    s.applySnapshot([{ networkId: 1, channels: [], dccChats: ['bob'], dccSecureChats: ['bob'] }]);
    expect(s.states[1]!.dccSecureChats).toEqual(['bob']);
  });
});

// IRCv3 metadata (#607).
describe('user metadata', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('keeps one record per lowercase nick and answers lookups in any case', () => {
    const networks = useNetworksStore();
    networks.applyUserMetadata(1, 'Bob', { displayName: 'Bob the Builder', avatarUrl: null });
    expect(networks.metadataFor(1, 'bob')).toEqual({
      displayName: 'Bob the Builder',
      avatarUrl: null,
    });
    expect(networks.metadataFor(1, 'BOB')?.displayName).toBe('Bob the Builder');
    expect(networks.metadataFor(2, 'bob')).toBeNull();
    expect(networks.metadataFor(null, 'bob')).toBeNull();
  });

  it('replaces the record whole, and forgets on null (a rename sends both)', () => {
    const networks = useNetworksStore();
    networks.applyUserMetadata(1, 'bob', { displayName: 'Bob', pronouns: 'he/him' });
    networks.applyUserMetadata(1, 'bob', { pronouns: 'he/him' });
    expect(networks.metadataFor(1, 'bob')).toEqual({ pronouns: 'he/him' });
    networks.applyUserMetadata(1, 'bob', null);
    networks.applyUserMetadata(1, 'bob2', { pronouns: 'he/him' });
    expect(networks.metadataFor(1, 'bob')).toBeNull();
    expect(networks.metadataFor(1, 'bob2')).toEqual({ pronouns: 'he/him' });
  });

  it('is seeded by the snapshot', () => {
    const networks = useNetworksStore();
    networks.applySnapshot([
      {
        networkId: 1,
        channels: [],
        userMetadata: { carol: { displayName: 'Carol' } },
        metadataLimits: { maxSubs: 10, maxKeys: 10, maxValueBytes: 512, beforeConnect: false },
      } as never,
    ]);
    expect(networks.metadataFor(1, 'Carol')).toEqual({ displayName: 'Carol' });
    expect(networks.states[1]?.metadataLimits?.maxSubs).toBe(10);
  });
});

describe('messages held in the send queue (#1326)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  const held = (id: string, target = '#c') => ({
    networkId: 1,
    target: ':server:',
    pending: { id, target, kind: 'privmsg', text: `text ${id}`, at: '2026-11-13T12:00:00.000Z' },
  });
  const ids = (store: ReturnType<typeof useNetworksStore>) =>
    (store.states[1]?.sendPending ?? []).map((p) => p.id);

  it('keeps each held message once, in the order they came', () => {
    const store = useNetworksStore();
    store.applySendPending(held('a'));
    store.applySendPending(held('b'));
    store.applySendPending(held('a'));
    expect(ids(store)).toEqual(['a', 'b']);
    expect(store.states[1].sendPending?.[0]).toMatchObject({ target: '#c', text: 'text a' });
  });

  it('removes one when the server says its wait is over, sent or not', () => {
    const store = useNetworksStore();
    store.applySendPending(held('a'));
    store.applySendPending(held('b'));
    store.applySendPendingDone({ networkId: 1, pendingId: 'a', sent: false });
    expect(ids(store)).toEqual(['b']);
    store.applySendPendingDone({ networkId: 1, pendingId: 'unknown', sent: true });
    expect(ids(store)).toEqual(['b']);
    store.applySendPendingDone({ networkId: 1, pendingId: 'b', sent: true });
    expect(ids(store)).toEqual([]);
  });
});

describe('casemapping (#1425)', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('takes the network’s mapping from the snapshot, and null when there is none', () => {
    const networks = useNetworksStore();
    networks.applySnapshot([
      { networkId: 1, channels: [], casemapping: 'rfc1459' },
      { networkId: 2, channels: [] },
      // A value this build doesn't know folds as an undeclared network.
      { networkId: 3, channels: [], casemapping: 'klingon' as never },
    ]);
    expect(networks.states[1]?.casemapping).toBe('rfc1459');
    expect(networks.states[2]?.casemapping).toBeNull();
    expect(networks.states[3]?.casemapping).toBeNull();
  });

  it('is replaced by a casemapping frame, and folds names from then on', async () => {
    const { foldName, sameName } = await import('../utils/foldName.js');
    const networks = useNetworksStore();
    networks.applySnapshot([{ networkId: 1, channels: [] }]);
    expect(sameName(1, 'foo[m]', 'FOO{M}')).toBe(false);
    networks.applyCasemapping({ networkId: 1, casemapping: 'rfc1459' });
    expect(sameName(1, 'foo[m]', 'FOO{M}')).toBe(true);
    expect(foldName(1, 'A[\\]^')).toBe('a{|}~');
    networks.applyCasemapping({ networkId: 1, casemapping: 'rfc1459-strict' });
    expect(foldName(1, 'A[\\]^')).toBe('a{|}^');
    // No network (the system buffer), or one never heard of: lowercase.
    expect(foldName(null, 'ÉLAN[')).toBe('élan[');
    expect(foldName(99, 'ÉLAN[')).toBe('élan[');
    expect(sameName(1, '', 'a')).toBe(false);
  });
});
