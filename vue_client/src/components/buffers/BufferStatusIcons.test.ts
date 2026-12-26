// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The topic bar's status icons (#422, #646).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { announceBuffersOnTouch } from '../../test-utils/announceBuffers.js';

vi.mock('../../composables/useSocket.js', () => ({ socketSend: vi.fn<() => boolean>(() => true) }));

import BufferStatusIcons from './BufferStatusIcons.vue';
import { useBuffersStore, type Buffer } from '../../stores/buffers.js';
import { useChannelNotifyStore } from '../../stores/channelNotify.js';
import { useFishTargetsStore } from '../../stores/fishTargets.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useNetworksStore } from '../../stores/networks.js';

beforeEach(() => {
  setActivePinia(createPinia());
  announceBuffersOnTouch();
});

function labels(buf: Buffer): string[] {
  const w = mount(BufferStatusIcons, { props: { buf } });
  return w.findAll('svg').map((svg) => {
    expect(svg.find('title').text()).toBe(svg.attributes('aria-label'));
    return svg.attributes('aria-label')!;
  });
}

describe('BufferStatusIcons', () => {
  it('renders nothing for a buffer with nothing to say', () => {
    const w = mount(BufferStatusIcons, {
      props: { buf: useBuffersStore().ensure(1, '#plain', 9001) },
    });
    expect(w.find('.status-icons').exists()).toBe(false);
  });

  describe('a DM whose peer is logged in (#646)', () => {
    const connected = (extra: Record<string, unknown>) =>
      useNetworksStore().applySnapshot([
        { networkId: 1, channels: [], state: 'connected', ...extra },
      ]);

    it('says which account, on the server\u2019s word', () => {
      connected({ peerAccounts: { bob: 'bobacct' } });
      const buffers = useBuffersStore();
      expect(labels(buffers.ensure(1, 'Bob', 9002))).toEqual(['Logged in as bobacct']);
      expect(labels(buffers.ensure(1, 'carol', 9003))).toEqual([]);
    });

    it('follows a peer-account frame in and out', () => {
      connected({ peerAccounts: {} });
      const networks = useNetworksStore();
      const bob = useBuffersStore().ensure(1, 'bob', 9004);
      networks.applyPeerAccount(1, 'Bob', 'bobacct');
      expect(labels(bob)).toEqual(['Logged in as bobacct']);
      networks.applyPeerAccount(1, 'bob', null);
      expect(labels(bob)).toEqual([]);
    });

    it('shows nothing while the network is not connected', () => {
      connected({ peerAccounts: { bob: 'bobacct' }, state: 'disconnected' });
      expect(labels(useBuffersStore().ensure(1, 'bob', 9004))).toEqual([]);
    });

    it('never marks a channel that shares the name', () => {
      connected({ peerAccounts: { '#bob': 'x' } });
      expect(labels(useBuffersStore().ensure(1, '#bob', 9005))).toEqual([]);
    });

    it('falls back to a held member list on a server that does not say', () => {
      connected({});
      const buffers = useBuffersStore();
      buffers.setMembers(1, '#one', [{ nick: 'bob', modes: [], away: false, account: 'bobacct' }]);
      expect(labels(buffers.ensure(1, 'bob', 9004))).toEqual(['Logged in as bobacct']);
    });
  });

  it('marks a channel or nick that has a FiSH key', () => {
    useFishTargetsStore().applySnapshot([{ networkId: 1, fishTargets: ['#secret', 'bob'] }]);
    expect(labels(useBuffersStore().ensure(1, '#Secret', 9006))).toEqual([
      'Encrypted with a FiSH key',
    ]);
    expect(labels(useBuffersStore().ensure(1, 'bob', 9004))).toEqual(['Encrypted with a FiSH key']);
    expect(labels(useBuffersStore().ensure(2, '#secret', 9007))).toEqual([]);
  });

  it('marks an always-notify channel', () => {
    useChannelNotifyStore().applyChange({
      bufferId: 7,
      networkId: 1,
      target: '#Loud',
      notifyAlways: true,
    });
    // By id: the server's spelling of the channel is not the buffer's.
    expect(labels(useBuffersStore().ensure(1, '#loud', 7))).toEqual(['Always notify']);
    expect(labels(useBuffersStore().ensure(1, '#quiet', 8))).toEqual([]);
  });

  it('marks a muted channel and a muted DM, not one that is only un-notified', () => {
    const rule = (id: number, channel: string, levels: string[]) => ({
      id,
      mask: '*',
      levels,
      channels: [channel],
      pattern: null,
      patternKind: null,
      isExcept: false,
      expiresAt: null,
    });
    useIgnoresStore().applySnapshot(
      [
        {
          networkId: 1,
          ignoredMasks: [
            rule(1, '#busy', ['NOUNREAD', 'NONOTIFY']),
            rule(2, 'carol', ['NOUNREAD', 'NONOTIFY']),
            rule(3, '#quiet', ['NONOTIFY']),
          ],
        },
      ],
      [],
    );
    const buffers = useBuffersStore();
    expect(labels(buffers.ensure(1, '#busy', 9008))).toEqual(['Muted']);
    expect(labels(buffers.ensure(1, 'carol', 9003))).toEqual(['Muted']);
    expect(labels(buffers.ensure(1, '#quiet', 9009))).toEqual([]);
  });

  it('shows every state that holds, encryption first', () => {
    useFishTargetsStore().applySnapshot([{ networkId: 1, fishTargets: ['#all'] }]);
    useChannelNotifyStore().applyChange({
      bufferId: 9,
      networkId: 1,
      target: '#all',
      notifyAlways: true,
    });
    expect(labels(useBuffersStore().ensure(1, '#all', 9))).toEqual([
      'Encrypted with a FiSH key',
      'Always notify',
    ]);
  });
});
