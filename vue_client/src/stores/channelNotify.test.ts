// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: unknown) => boolean>(() => true),
}));

import { useChannelNotifyStore } from './channelNotify.js';
import { useNetworksStore } from './networks.js';

// The server keys the flag by its buffer row's casing, the callers by the open
// buffer's (#327).
describe('channelNotify store across casings', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('answers for a name the server cased differently', () => {
    const notify = useChannelNotifyStore();
    notify.applySnapshot([{ networkId: 1, channelNotify: { '#Chan': { notifyAlways: true } } }]);
    expect(notify.notifyAlways(1, '#chan')).toBe(true);
    expect(notify.notifyAlways(1, '#other')).toBe(false);
    expect(notify.notifyAlways(2, '#chan')).toBe(false);
  });

  it('folds by the network casemapping', () => {
    useNetworksStore().applyCasemapping({ networkId: 1, casemapping: 'rfc1459' });
    useNetworksStore().applyCasemapping({ networkId: 2, casemapping: 'ascii' });
    const notify = useChannelNotifyStore();
    notify.applyChange(1, '#a[b]', { notifyAlways: true });
    notify.applyChange(2, '#a[b]', { notifyAlways: true });
    expect(notify.notifyAlways(1, '#A{B}')).toBe(true);
    expect(notify.notifyAlways(2, '#a{b}')).toBe(false);
  });

  it('turns off an entry held under another casing, and keeps one entry when on', () => {
    const notify = useChannelNotifyStore();
    notify.applyChange(1, '#chan', { notifyAlways: true });
    notify.applyChange(1, '#Chan', { notifyAlways: true });
    expect(notify.alwaysNotifyChannels).toEqual([{ networkId: 1, target: '#Chan' }]);
    notify.applyChange(1, '#CHAN', { notifyAlways: false });
    expect(notify.alwaysNotifyChannels).toEqual([]);
  });

  // Twins from before a refold merge can each leave an entry.
  it('turns off every entry that folds to the name', () => {
    const notify = useChannelNotifyStore();
    notify.applySnapshot([
      {
        networkId: 1,
        channelNotify: { '#a[b]': { notifyAlways: true }, '#A{B}': { notifyAlways: true } },
      },
    ]);
    useNetworksStore().applyCasemapping({ networkId: 1, casemapping: 'rfc1459' });
    notify.applyChange(1, '#a{b}', { notifyAlways: false });
    expect(notify.notifyAlways(1, '#a{b}')).toBe(false);
  });

  it('drops and rekeys by the folded name', () => {
    const notify = useChannelNotifyStore();
    notify.applyChange(1, '#Chan', { notifyAlways: true });
    // A rename that changes only the casing keeps the flag.
    notify.rekeyBuffer(1, '#chan', '#CHAN');
    expect(notify.alwaysNotifyChannels).toEqual([{ networkId: 1, target: '#CHAN' }]);
    notify.rekeyBuffer(1, '#chan', '#new');
    expect(notify.alwaysNotifyChannels).toEqual([{ networkId: 1, target: '#new' }]);
    // A drop is exact: a refold merge drops a twin that folds onto the survivor.
    notify.dropBuffer(1, '#NEW');
    expect(notify.alwaysNotifyChannels).toEqual([{ networkId: 1, target: '#new' }]);
    notify.dropBuffer(1, '#new');
    expect(notify.alwaysNotifyChannels).toEqual([]);
  });
});
