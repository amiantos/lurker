// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The DCC chat buffer's "not connected" line (#270). A `=nick` buffer has no
// IRC presence (peerFor answers null), so the DCC session is its only signal.

import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

import StatusBar from './StatusBar.vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';

function mountOn(
  target: string,
  state: Record<string, unknown>,
  props: { compact?: boolean } = {},
) {
  const networks = useNetworksStore();
  networks.networks = [{ id: 1, name: 'libera' }] as never;
  networks.states[1] = { networkId: 1, channels: [], ...state } as never;
  networks.activeKey = useBuffersStore().ensure(1, target, 9001).key;
  return mount(StatusBar, {
    props,
    global: { stubs: { SuggestionStrip: true, MircColorPicker: true, UploadMenu: true } },
  });
}

const statusText = (w: ReturnType<typeof mountOn>) => w.find('.peer-status').text();

describe('StatusBar — DCC chat session state', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('says a chat with no live session is not connected, styled like an offline peer', () => {
    const w = mountOn('=bob', { state: 'connected', dccChats: [] });
    expect(statusText(w)).toContain('DCC chat with bob is not connected');
    expect(statusText(w)).toContain('/dcc chat bob');
    expect(w.find('.peer-status').classes()).toContain('offline');
  });

  it('shows nothing while the session is live', () => {
    const w = mountOn('=bob', { state: 'connected', dccChats: ['bob'] });
    expect(w.find('.peer-status').exists()).toBe(false);
  });

  it('reads the DCC session, never the network, so a live chat stays live offline', () => {
    const w = mountOn('=bob', { state: 'disconnected', dccChats: ['bob'] });
    expect(w.find('.peer-status').exists()).toBe(false);
  });

  it('matches the peer case-insensitively', () => {
    const w = mountOn('=BoB', { state: 'connected', dccChats: ['bob'] });
    expect(w.find('.peer-status').exists()).toBe(false);
  });

  it("leaves a DM's own offline line alone", () => {
    const w = mountOn('bob', { state: 'disconnected' });
    expect(statusText(w)).toBe('bob is offline');
  });
});

// A chat over TLS (#1157): the connected line naming the cipher scrolls away,
// and nothing else in a `=nick` buffer tells a secure chat from a plain one.
describe('StatusBar — secure DCC chat', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('shows the lock for a live chat over TLS', () => {
    const w = mountOn('=bob', { state: 'connected', dccChats: ['bob'], dccSecureChats: ['bob'] });
    expect(w.find('.seg.secure').exists()).toBe(true);
    expect(w.find('.seg.secure').text()).toBe('secure');
  });

  it('keeps the lock and drops the word on a phone', () => {
    const w = mountOn(
      '=bob',
      { state: 'connected', dccChats: ['bob'], dccSecureChats: ['bob'] },
      { compact: true },
    );
    expect(w.find('.seg.secure').exists()).toBe(true);
    expect(w.find('.seg.secure').text()).toBe('');
  });

  it('shows nothing for a plain chat, or a secure one that has ended', () => {
    expect(
      mountOn('=bob', { state: 'connected', dccChats: ['bob'] })
        .find('.seg.secure')
        .exists(),
    ).toBe(false);
    const ended = mountOn('=bob', { state: 'connected', dccChats: [], dccSecureChats: ['bob'] });
    expect(ended.find('.seg.secure').exists()).toBe(false);
    expect(statusText(ended)).toContain('not connected');
  });

  // `/dcc chat bob` after a secure chat would start the next one in the clear.
  it('suggests a secure re-offer once a secure chat has ended', () => {
    const w = mountOn('=bob', { state: 'connected', dccChats: [], dccSecureChats: ['bob'] });
    expect(statusText(w)).toBe(
      'Secure DCC chat with bob is not connected — /dcc chat -secure bob to start a new one',
    );
    expect(w.find('.peer-status').classes()).toContain('offline');
  });
});
