// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The "Unread ↑" button and a buffer opened before its backlog (#1611). A
// channel that has not been opened since connect is a shell: it holds only the
// live lines that reached it, and the marker sits just above them. Judged
// there, the marker was "seen" (a few lines, marker in view) or its button was
// raised and then dropped by the backlog's scroll reset (a screenful, marker
// above), and either way the real backlog arrived with no button.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MessageList from './MessageList.vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import {
  useScrollState,
  requestScrollToBottom,
  requestScrollToUnread,
  resetScrollState,
} from '../composables/useScrollState.js';
import { socketSend } from '../composables/useSocket.js';

vi.mock('../composables/useSocket.js', () => ({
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

// A shell read through line 10, holding the `stray` lines that arrived live.
function openShell(stray: number[]) {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
  const b = buffers.ensure(1, '#chan', 9);
  b.messages = stray.map(line) as never;
  b.unseeded = true;
  b.joined = true;
  b.hasMoreOlder = true;
  b.loadingHistory = true;
  b.lastReadId = 10;
  b.dividerAfterId = 10;
  networks.activeKey = '1::#chan';
  wrapper = mount(MessageList, { attachTo: document.body });
  return { b, w: wrapper };
}

// The marker reports itself to the observer, as it does when it mounts.
function report() {
  const intersecting = dividerTop >= 0 && dividerTop < 500;
  observed?.([
    {
      isIntersecting: intersecting,
      boundingClientRect: rect(dividerTop, 20),
      rootBounds: rect(0, 500),
    },
  ]);
}

async function settle(w: VueWrapper) {
  await w.vm.$nextTick();
  await w.vm.$nextTick();
}

describe('MessageList — jump to unread on a buffer opened before its backlog (#1611)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetScrollState();
    observed = null;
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
    wrapper?.unmount();
    wrapper = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // The backlog: everything since line 10, the marker now far above the tail.
  async function hydrate(b: ReturnType<typeof openShell>['b'], w: VueWrapper) {
    b.messages = Array.from({ length: 150 }, (_, i) => line(11 + i)) as never;
    b.unseeded = false;
    b.loadingHistory = false;
    dividerTop = -3000;
    await settle(w);
  }

  it('offers the button when the backlog lands, though the marker was in view over a stray line', async () => {
    dividerTop = 40;
    const { b, w } = openShell([160]);
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    expect(unreadAnchor.value).toBeNull();

    await hydrate(b, w);
    report();
    expect(unreadAnchor.value).toBe('up');
  });

  it('offers it without waiting on the observer, which has no change to report', async () => {
    // A screenful of stray lines: the marker is above the view before the
    // backlog and after it.
    dividerTop = -400;
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 131 + i));
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    // Not over a shell's lines: the jump would land on the wrong rows.
    expect(unreadAnchor.value).toBeNull();

    await hydrate(b, w);
    expect(unreadAnchor.value).toBe('up');
  });

  it('offers it when the backlog is the very rows the shell held', async () => {
    // Nothing for the rows watcher to see: same length, same ends.
    dividerTop = -400;
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 131 + i));
    await settle(w);
    const { unreadAnchor } = useScrollState();
    expect(unreadAnchor.value).toBeNull();
    b.unseeded = false;
    b.loadingHistory = false;
    await settle(w);
    await settle(w);
    expect(unreadAnchor.value).toBe('up');
  });

  it('judges the marker in a slice jumped to on a shell, once the slice is in', async () => {
    dividerTop = 40;
    const { b, w } = openShell([160]);
    // The jump is asked for: detached at once, the stray line still the list.
    b.detached = true;
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    expect(unreadAnchor.value).toBeNull();
    b.messages = Array.from({ length: 40 }, (_, i) => line(11 + i)) as never;
    b.loadingHistory = false;
    dividerTop = -400;
    await settle(w);
    await settle(w);
    report();
    expect(unreadAnchor.value).toBe('up');
  });

  it('offers it on a buffer entered from one whose marker was off screen too', async () => {
    // Both buffers came with their rows. The marker is one element, moved from
    // list to list: off screen before the switch and after it, the observer
    // has no change to report.
    dividerTop = -400;
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 11 + i));
    b.unseeded = false;
    b.loadingHistory = false;
    const buffers = useBuffersStore();
    const other = buffers.ensure(1, '#other', 10);
    other.messages = Array.from({ length: 30 }, (_, i) => ({
      ...line(211 + i),
      bufferId: 10,
      target: '#other',
    })) as never;
    other.joined = true;
    other.lastReadId = 215;
    other.dividerAfterId = 215;
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    expect(unreadAnchor.value).toBe('up');
    const marker = w.find('.unread-divider').element;

    useNetworksStore().activeKey = '1::#other';
    await settle(w);
    expect(w.find('.unread-divider').element).toBe(marker);
    expect(w.text()).toContain('line 240');
    expect(unreadAnchor.value).toBe('up');
  });

  it('still counts a marker that is in view once the backlog is in', async () => {
    dividerTop = 40;
    const { b, w } = openShell([160]);
    await settle(w);
    b.messages = [line(11), line(12)] as never;
    b.unseeded = false;
    b.loadingHistory = false;
    dividerTop = 300;
    await settle(w);
    report();
    const { unreadAnchor } = useScrollState();
    expect(unreadAnchor.value).toBeNull();
    // Seen: lines pushing it off the top later do not raise the button.
    dividerTop = -50;
    report();
    expect(unreadAnchor.value).toBeNull();
  });

  it('jumps to the place of a marker whose line is gone, and never to an empty list', async () => {
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 131 + i));
    b.unseeded = false;
    b.loadingHistory = false;
    b.oldestId = 131;
    await settle(w);
    b.loadingHistory = false; // without layout it always reaches for an older page
    vi.mocked(socketSend).mockClear();
    requestScrollToUnread();
    await settle(w);
    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'around', anchorId: 10, nearest: true }),
    );

    // An older server has nothing to say about a line it doesn't hold.
    useBuffersStore().applyAroundSlice(1, '#chan', {
      token: b.pendingHistoryToken,
      anchorId: 10,
      events: [],
      anchorMissing: true,
    });
    await settle(w);
    expect(w.text()).toContain('line 160');
    expect(b.detached).toBe(false);
  });

  it('asks for the marker once the page on its way is in, and lands without a glide', async () => {
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 131 + i));
    b.unseeded = false;
    b.oldestId = 131;
    await settle(w);
    const into = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
    vi.mocked(socketSend).mockClear();
    b.loadingHistory = true;
    requestScrollToUnread();
    await settle(w);
    // Not the top of what is held: that is not where the marker belongs.
    expect(into).not.toHaveBeenCalled();
    expect(socketSend).not.toHaveBeenCalled();

    b.loadingHistory = false;
    await settle(w);
    await settle(w);
    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'around', anchorId: 10, nearest: true }),
    );
    useBuffersStore().applyAroundSlice(1, '#chan', {
      token: b.pendingHistoryToken,
      anchorId: 10,
      events: Array.from({ length: 40 }, (_, i) => line(50 + i)),
      hasMoreOlder: false,
      hasMoreNewer: true,
    });
    await settle(w);
    await settle(w);
    expect(into).toHaveBeenCalledWith({ block: 'center', behavior: 'instant' });
    expect(w.text()).toContain('line 50');
  });

  it('drops a jump waiting on a page when they go to the present instead', async () => {
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 131 + i));
    b.unseeded = false;
    b.oldestId = 131;
    await settle(w);
    b.loadingHistory = true;
    vi.mocked(socketSend).mockClear();
    requestScrollToUnread();
    await settle(w);
    requestScrollToBottom();
    b.loadingHistory = false;
    await settle(w);
    await settle(w);
    expect(socketSend).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'around' }));
  });
});
