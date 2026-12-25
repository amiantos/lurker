// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The unread marker and its "Jump to unread" button across a visit (#1697):
// the button stays until the marker has been seen, and looking away from the
// client takes nothing off the screen. Only a line that lands while nobody is
// here moves the marker, and only then is the button offered again.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import MessageList from './MessageList.vue';
import { useBuffersStore } from '../../stores/buffers.js';
import { useNetworksStore } from '../../stores/networks.js';
import { resetScrollState, useScrollState } from '../../composables/useScrollState.js';
import { useSettingsStore } from '../../stores/settings.js';

const attention = vi.hoisted(() => ({
  attended: true,
  listeners: [] as Array<(attended: boolean) => void>,
}));
vi.mock('../../composables/useAttention.js', async (original) => ({
  ...(await original<typeof import('../../composables/useAttention.js')>()),
  isAttended: () => attention.attended,
  onAttentionChange: (cb: (attended: boolean) => void) => {
    attention.listeners.push(cb);
    return () => {};
  },
}));
vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

type Observed = (entries: Array<Partial<IntersectionObserverEntry>>) => void;
let observed: Observed | null = null;
// Where the marker is, as the list would measure it. The scroller is 0–500.
let dividerTop = 0;
let wrapper: VueWrapper | null = null;

const line = (id: number) => ({
  id,
  networkId: 1,
  bufferId: 9,
  target: '#chan',
  type: 'message',
  nick: 'alice',
  text: `line ${id}`,
  userhost: 'alice!~u@host',
  time: new Date(Date.UTC(2026, 9, 25, 12, 0, id)).toISOString(),
  self: false,
});

const rect = (top: number, height: number) =>
  ({ top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top }) as DOMRect;

// A buffer read through line 10 and opened with lines 11–40 unread.
function open() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
  const b = buffers.ensure(1, '#chan', 9);
  b.messages = Array.from({ length: 40 }, (_, i) => line(1 + i)) as never;
  b.joined = true;
  b.hasMoreOlder = false;
  b.lastReadId = 40;
  b.dividerAfterId = 10;
  networks.activeKey = '1::#chan';
  wrapper = mount(MessageList, { attachTo: document.body });
  return { b, buffers, w: wrapper };
}

function report() {
  observed?.([
    {
      isIntersecting: dividerTop >= 0 && dividerTop < 500,
      boundingClientRect: rect(dividerTop, 20),
      rootBounds: rect(0, 500),
    },
  ]);
}

async function settle(w: VueWrapper) {
  await w.vm.$nextTick();
  await w.vm.$nextTick();
}

// Leave the client, or come back to it, as useChatBootstrap wires it.
async function attend(attended: boolean, w: VueWrapper) {
  attention.attended = attended;
  const buffers = useBuffersStore();
  if (attended) buffers.resumeReading();
  else buffers.pauseReading();
  for (const cb of attention.listeners) cb(attended);
  await settle(w);
}

describe('MessageList — the unread marker across a visit (#1697)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetScrollState();
    observed = null;
    attention.attended = true;
    attention.listeners = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: Observed) {
          observed = cb;
        }
        observe() {}
        takeRecords() {
          return [];
        }
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('unread-divider') ? rect(dividerTop, 20) : rect(0, 500);
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    wrapper?.unmount();
    wrapper = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const marker = (w: VueWrapper) => w.find('.unread-divider');

  it('keeps the button until the marker is seen, however long that takes', async () => {
    vi.useFakeTimers();
    dividerTop = -3000;
    const { w } = open();
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    expect(unreadAnchor.value).toBe('up');
    // It used to retire five seconds in.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(unreadAnchor.value).toBe('up');
    // Scrolled to: seen, and gone for the visit.
    dividerTop = 200;
    report();
    expect(unreadAnchor.value).toBeNull();
    dividerTop = -400;
    report();
    expect(unreadAnchor.value).toBeNull();
  });

  it('leaves the marker where it is when nobody is at the client', async () => {
    dividerTop = 200;
    const { b, w } = open();
    await settle(w);
    report();
    expect(marker(w).exists()).toBe(true);
    const before = marker(w).element.nextElementSibling?.getAttribute('data-msg-id');

    await attend(false, w);
    // The store's boundary is the read pointer now; the list holds the old one.
    expect(b.dividerAfterId).toBe(40);
    expect(marker(w).exists()).toBe(true);
    await attend(true, w);
    expect(marker(w).exists()).toBe(true);
    expect(marker(w).element.nextElementSibling?.getAttribute('data-msg-id')).toBe(before);
  });

  it('does not offer the button again for a marker that sat through the absence', async () => {
    dividerTop = 200;
    const { w } = open();
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    // Seen, then read past: it is off the top.
    dividerTop = -400;
    report();
    expect(unreadAnchor.value).toBeNull();

    await attend(false, w);
    await attend(true, w);
    expect(unreadAnchor.value).toBeNull();
  });

  it('moves the marker above a line that lands while they are gone, and offers the button', async () => {
    dividerTop = 200;
    const { b, buffers, w } = open();
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();

    await attend(false, w);
    buffers.pushMessage(line(41) as never);
    await settle(w);
    expect(b.dividerAfterId).toBe(40);
    expect(marker(w).element.nextElementSibling?.getAttribute('data-msg-id')).toBe('41');
    expect(w.findAll('.unread-divider')).toHaveLength(1);
    // The held one is retired: it does not come back if line 41 goes.
    expect(b.dividerHeldId).toBeNull();

    // Back, with the new marker below the view: nobody has seen this one.
    dividerTop = 900;
    await attend(true, w);
    expect(unreadAnchor.value).toBe('down');
  });

  it('keeps the marker when the line that lands is one the list does not draw', async () => {
    dividerTop = 200;
    const { buffers, w } = open();
    await settle(w);
    report();
    await attend(false, w);
    // A user mode change is never drawn.
    buffers.pushMessage({ ...line(41), type: 'usermode' } as never);
    await settle(w);
    expect(marker(w).exists()).toBe(true);
    expect(marker(w).element.nextElementSibling?.getAttribute('data-msg-id')).toBe('11');
  });

  it('moves the marker for lines that land by a reconnect after they are back', async () => {
    dividerTop = 200;
    const { b, w } = open();
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    await attend(false, w);
    await attend(true, w);
    // The catch-up, appended with someone here.
    b.messages = [...b.messages, line(41), line(42)] as never;
    dividerTop = 900;
    await settle(w);
    expect(marker(w).element.nextElementSibling?.getAttribute('data-msg-id')).toBe('41');
    expect(unreadAnchor.value).toBe('down');
  });

  it('does not count a marker standing in for one older than the rows held', async () => {
    dividerTop = 200;
    const { b, w } = open();
    b.hasMoreOlder = true;
    b.oldestId = 1;
    b.dividerAfterId = 0.5; // older than every row held
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    expect(unreadAnchor.value).toBe('up');
  });

  describe('opening at the marker (chat.open_at_unread, #1692)', () => {
    it('jumps to a marker that is off screen on entry, once', async () => {
      useSettingsStore().values = { 'chat.open_at_unread': true } as never;
      useSettingsStore().loaded = true;
      dividerTop = -3000;
      const { scrollToUnreadToken } = useScrollState();
      const before = scrollToUnreadToken.value;
      const { b, w } = open();
      await settle(w);
      await settle(w);
      expect(scrollToUnreadToken.value).toBe(before + 1);
      // A backlog replaced later in the visit does not jump again.
      b.messages = Array.from({ length: 40 }, (_, i) => line(101 + i)) as never;
      await settle(w);
      await settle(w);
      expect(scrollToUnreadToken.value).toBe(before + 1);
    });

    it('stays at the newest line when the marker is already in view', async () => {
      useSettingsStore().values = { 'chat.open_at_unread': true } as never;
      useSettingsStore().loaded = true;
      dividerTop = 200;
      const { scrollToUnreadToken } = useScrollState();
      const before = scrollToUnreadToken.value;
      const { w } = open();
      await settle(w);
      await settle(w);
      expect(scrollToUnreadToken.value).toBe(before);
    });

    it('does not jump again when the list is mounted again in the same visit', async () => {
      useSettingsStore().values = { 'chat.open_at_unread': true } as never;
      useSettingsStore().loaded = true;
      dividerTop = -3000;
      const { scrollToUnreadToken } = useScrollState();
      const before = scrollToUnreadToken.value;
      const { w } = open();
      await settle(w);
      await settle(w);
      expect(scrollToUnreadToken.value).toBe(before + 1);
      // The phone's member screen and back.
      w.unmount();
      wrapper = mount(MessageList, { attachTo: document.body });
      await settle(wrapper);
      await settle(wrapper);
      expect(scrollToUnreadToken.value).toBe(before + 1);
    });

    it('waits for the settings, and for someone to be here', async () => {
      useSettingsStore().values = { 'chat.open_at_unread': true } as never;
      dividerTop = -3000;
      attention.attended = false;
      const { scrollToUnreadToken } = useScrollState();
      const before = scrollToUnreadToken.value;
      const { w } = open();
      await settle(w);
      useSettingsStore().loaded = true;
      await settle(w);
      expect(scrollToUnreadToken.value).toBe(before);
      await attend(true, w);
      await settle(w);
      expect(scrollToUnreadToken.value).toBe(before + 1);
    });

    it('leaves a visit that came for a message where it is', async () => {
      useSettingsStore().values = { 'chat.open_at_unread': true } as never;
      useSettingsStore().loaded = true;
      dividerTop = -3000;
      const { scrollToUnreadToken } = useScrollState();
      const before = scrollToUnreadToken.value;
      const { b, w } = open();
      b.openedAtUnread = true; // as useJumpToMessage leaves it
      await settle(w);
      await settle(w);
      expect(scrollToUnreadToken.value).toBe(before);
    });

    it('does nothing with the setting off', async () => {
      useSettingsStore().loaded = true;
      dividerTop = -3000;
      const { scrollToUnreadToken } = useScrollState();
      const before = scrollToUnreadToken.value;
      const { w } = open();
      await settle(w);
      await settle(w);
      expect(scrollToUnreadToken.value).toBe(before);
    });
  });
});
