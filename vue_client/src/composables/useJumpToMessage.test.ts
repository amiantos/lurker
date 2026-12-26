// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { ref, nextTick } from 'vue';

// socketSend reports success so loadAround mints a token instead of bailing.
const h = vi.hoisted(() => ({ activeKey: null as string | null, push: vi.fn<() => void>() }));

vi.mock('../stores/networks.js', () => ({
  useNetworksStore: () => ({
    get activeKey() {
      return h.activeKey;
    },
    set activeKey(v: string | null) {
      h.activeKey = v;
    },
    setActive(key: string) {
      h.activeKey = key;
    },
  }),
}));
vi.mock('../stores/toasts.js', () => ({ useToastsStore: () => ({ push: h.push }) }));
vi.mock('./useSocket.js', () => ({ socketSend: vi.fn<() => boolean>(() => true) }));

import { useBuffersStore } from '../stores/buffers.js';
import { socketSend } from './useSocket.js';
import { useJumpToMessage } from './useJumpToMessage.js';
import { announceBuffersOnTouch } from '../test-utils/announceBuffers.js';

const NET = 1;

beforeEach(() => {
  setActivePinia(createPinia());
  announceBuffersOnTouch();
  h.activeKey = null;
  h.push.mockClear();
});

describe('useJumpToMessage', () => {
  it('arms pendingScrollId immediately when the message is already in memory', () => {
    const store = useBuffersStore();
    const buf = store.ensure(NET, '#chan', 9001);
    buf.messages.push({ id: 5, networkId: NET, target: '#chan', type: 'message' } as any);

    const pendingScrollId = ref<number | null>(null);
    const jump = useJumpToMessage({ pendingScrollId });
    jump({ networkId: NET, target: '#chan', messageId: 5 });

    expect(pendingScrollId.value).toBe(5);
  });

  it('re-arms for a repeat jump to the same id by bouncing through null', async () => {
    const store = useBuffersStore();
    const buf = store.ensure(NET, '#chan', 9001);
    buf.messages.push({ id: 5, networkId: NET, target: '#chan', type: 'message' } as any);

    const pendingScrollId = ref<number | null>(null);
    const jump = useJumpToMessage({ pendingScrollId });
    jump({ networkId: NET, target: '#chan', messageId: 5 });
    expect(pendingScrollId.value).toBe(5);

    // Same id again would be a no-op for MessageList's watcher without the bounce.
    jump({ networkId: NET, target: '#chan', messageId: 5 });
    expect(pendingScrollId.value).toBe(null);
    await nextTick();
    expect(pendingScrollId.value).toBe(5);
  });

  it('arms after the around-slice lands when the message is off-screen (not by length)', async () => {
    const store = useBuffersStore();
    store.ensure(NET, '#chan', 9001); // target message is not in memory

    const pendingScrollId = ref<number | null>(null);
    const jump = useJumpToMessage({ pendingScrollId });
    jump({ networkId: NET, target: '#chan', messageId: 100 });

    expect(pendingScrollId.value).toBe(null);
    const buf = store.findByTarget(NET, '#chan')!;
    expect(buf.loadingHistory).toBe(true);

    store.applyAroundSlice(NET, '#chan', {
      token: buf.pendingHistoryToken,
      events: [{ id: 100, networkId: NET, target: '#chan', type: 'message' }],
      hasMoreOlder: false,
      hasMoreNewer: false,
    });
    await nextTick();

    expect(pendingScrollId.value).toBe(100);
  });

  it('is not disarmed by a concurrent older-history pager (token-keyed, not loadingHistory)', async () => {
    const store = useBuffersStore();
    store.ensure(NET, '#chan', 9001);

    const pendingScrollId = ref<number | null>(null);
    const jump = useJumpToMessage({ pendingScrollId });
    jump({ networkId: NET, target: '#chan', messageId: 100 });

    const buf = store.findByTarget(NET, '#chan')!;
    const token = buf.pendingHistoryToken;

    // prependHistory clears loadingHistory with no token guard but leaves
    // pendingHistoryToken alone: a loadingHistory watch would lose the jump here.
    store.prependHistory(
      NET,
      '#chan',
      [{ id: 5, networkId: NET, target: '#chan', type: 'message' } as any],
      false,
      undefined,
    );
    await nextTick();
    expect(pendingScrollId.value).toBe(null);

    store.applyAroundSlice(NET, '#chan', {
      token,
      events: [{ id: 100, networkId: NET, target: '#chan', type: 'message' }],
      hasMoreOlder: false,
      hasMoreNewer: false,
    });
    await nextTick();
    expect(pendingScrollId.value).toBe(100);
  });

  it('does not arm a same-length slice that omits the target (superseded jump)', async () => {
    const store = useBuffersStore();
    store.ensure(NET, '#chan', 9001);

    const pendingScrollId = ref<number | null>(null);
    const jump = useJumpToMessage({ pendingScrollId });
    jump({ networkId: NET, target: '#chan', messageId: 100 });

    const buf = store.findByTarget(NET, '#chan')!;
    store.applyAroundSlice(NET, '#chan', {
      token: buf.pendingHistoryToken,
      events: [{ id: 7, networkId: NET, target: '#chan', type: 'message' }],
      hasMoreOlder: false,
      hasMoreNewer: false,
    });
    await nextTick();

    expect(pendingScrollId.value).toBe(null);
  });

  it('says so, and keeps the buffer, when the message is gone', async () => {
    const store = useBuffersStore();
    const buf = store.ensure(NET, '#chan', 9001);
    buf.messages = [{ id: 200, networkId: NET, target: '#chan', type: 'message' }];
    const jump = useJumpToMessage({ pendingScrollId: ref<number | null>(null) });
    jump({ networkId: NET, target: '#chan', messageId: 100 });
    // A live line refetches the tail: that request must not pass for a newer
    // jump and swallow the notice.
    store.pushLive({ id: 201, networkId: NET, target: '#chan', type: 'message' });
    store.applyAroundSlice(NET, '#chan', {
      token: buf.pendingHistoryToken,
      events: [],
      anchorMissing: true,
    });
    await nextTick();
    await nextTick();
    expect(buf.messages).toHaveLength(1);
    expect(h.push).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Couldn’t load that message' }),
    );
  });

  it('shows a "Buffer is closed" notice instead of jumping into a closed buffer', () => {
    const pendingScrollId = ref<number | null>(null);
    const jump = useJumpToMessage({ pendingScrollId });
    jump({ networkId: NET, target: '#never-opened', messageId: 9 });

    expect(pendingScrollId.value).toBe(null);
    expect(h.push).toHaveBeenCalledWith(expect.objectContaining({ title: 'Buffer is closed' }));
  });

  it('warns "Not connected" instead of silently failing when the slice can\'t be sent', () => {
    const store = useBuffersStore();
    store.ensure(NET, '#chan', 9001); // target message is not in memory
    // Not a one-shot mock: activate() also sends and would consume it.
    (socketSend as any).mockReturnValue(false);
    try {
      const pendingScrollId = ref<number | null>(null);
      const jump = useJumpToMessage({ pendingScrollId });
      jump({ networkId: NET, target: '#chan', messageId: 100 });

      expect(pendingScrollId.value).toBe(null);
      expect(h.push).toHaveBeenCalledWith(expect.objectContaining({ title: 'Not connected' }));
    } finally {
      (socketSend as any).mockReturnValue(true);
    }
  });
});
