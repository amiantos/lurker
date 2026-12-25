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
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import {
  useScrollState,
  requestScrollToBottom,
  requestScrollToUnread,
  resetScrollState,
} from '../../composables/useScrollState.js';
import { socketSend } from '../../composables/useSocket.js';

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

  // A buffer whose marker is older than its rows, with an older page asked for.
  async function pageOnItsWay() {
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 131 + i));
    b.unseeded = false;
    b.oldestId = 131;
    b.loadingHistory = true;
    await settle(w);
    const into = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
    vi.mocked(socketSend).mockClear();
    requestScrollToUnread();
    await settle(w);
    return { b, w, into };
  }
  const slice = (token: number | null, anchorId: number, from: number) => ({
    token,
    anchorId,
    events: Array.from({ length: 40 }, (_, i) => line(from + i)),
    hasMoreOlder: false,
    hasMoreNewer: true,
  });

  it('fetches the marker with a page on its way, and lands on it without a glide', async () => {
    const { b, w, into } = await pageOnItsWay();
    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'around', anchorId: 10, nearest: true }),
    );
    // The page lands first. Not the top of that: the marker is not there.
    const buffers = useBuffersStore();
    buffers.prependHistory(1, '#chan', [line(130)] as never, true, undefined);
    await settle(w);
    await settle(w);
    expect(into).not.toHaveBeenCalled();
    // Nor another page, which would be joined to the slice's rows.
    expect(socketSend).not.toHaveBeenCalledWith(expect.objectContaining({ before: 130 }));

    buffers.applyAroundSlice(1, '#chan', slice(b.pendingHistoryToken, 10, 50));
    await settle(w);
    await settle(w);
    expect(into).toHaveBeenCalledWith({ block: 'center', behavior: 'instant' });
    expect(w.text()).toContain('line 50');
  });

  it('drops the button on landing, where the stand-in was in view too', async () => {
    dividerTop = 40;
    const { b, w } = await pageOnItsWay();
    report();
    const { unreadAnchor } = useScrollState();
    expect(unreadAnchor.value).toBe('up');
    useBuffersStore().applyAroundSlice(1, '#chan', slice(b.pendingHistoryToken, 10, 50));
    await settle(w);
    await settle(w);
    // No report(): the marker was in view and is in view.
    expect(unreadAnchor.value).toBeNull();
  });

  it('leaves the list to a jump to a message asked for since', async () => {
    const { b, w, into } = await pageOnItsWay();
    const buffers = useBuffersStore();
    const stale = b.pendingHistoryToken;
    buffers.loadAround(1, '#chan', 60);
    await settle(w);
    buffers.applyAroundSlice(1, '#chan', slice(stale, 10, 11));
    buffers.applyAroundSlice(1, '#chan', slice(b.pendingHistoryToken, 60, 50));
    await settle(w);
    await settle(w);
    expect(w.text()).toContain('line 50');
    expect(into).not.toHaveBeenCalled();
  });

  it('leaves the list to the way back to the present', async () => {
    const { b, w, into } = await pageOnItsWay();
    const buffers = useBuffersStore();
    buffers.returnToPresent(1, '#chan');
    buffers.applyAroundSlice(1, '#chan', slice(b.pendingHistoryToken, 10, 50));
    await settle(w);
    await settle(w);
    expect(socketSend).toHaveBeenCalledWith(expect.objectContaining({ mode: 'latest' }));
    expect(into).not.toHaveBeenCalled();
  });

  it('is not undone by the pager at the foot of the rows it is about to replace', async () => {
    const { b, w } = await pageOnItsWay();
    const token = b.pendingHistoryToken;
    useBuffersStore().prependHistory(1, '#chan', [line(130)] as never, true, undefined);
    await settle(w);
    // Without layout, the top of the list is its bottom too.
    await w.find('.message-list').trigger('scroll');
    await new Promise((r) => setTimeout(r, 200)); // the pagers' debounce
    expect(socketSend).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'latest' }));
    expect(b.pendingHistoryToken).toBe(token);
  });

  it('takes the list over from a jump to a message still holding it', async () => {
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 5 + i));
    b.unseeded = false;
    b.oldestId = 5;
    b.hasMoreOlder = false;
    b.loadingHistory = false;
    dividerTop = 2000;
    await settle(w);
    // Every row is off centre, always, so a hold scrolls each frame it lives.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('message-list') ? rect(0, 500) : rect(2000, 20);
    });
    const el = w.find('.message-list').element;
    const held: string[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (
      this: HTMLElement,
    ) {
      held.push(this.dataset.msgId ?? 'marker');
      el.scrollTop += 1;
    });
    const frames = async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
    };
    await w.setProps({ pendingScrollId: 20 });
    await frames();
    expect(held.filter((h) => h === '20').length).toBeGreaterThan(1);

    requestScrollToUnread();
    await settle(w);
    held.length = 0;
    await frames();
    expect(held.length).toBeGreaterThan(0);
    expect(new Set(held)).toEqual(new Set(['marker']));

    // And none once they go back to the present.
    await w.setProps({ pendingScrollId: 21 });
    await frames();
    expect(held).toContain('21');
    requestScrollToBottom();
    await settle(w);
    held.length = 0;
    await frames();
    expect(held).toEqual([]);
  });

  it('goes on centring the marker when the list grows after running out of room', async () => {
    const { b, w } = openShell(Array.from({ length: 30 }, (_, i) => 5 + i));
    b.unseeded = false;
    b.oldestId = 5;
    b.hasMoreOlder = false;
    b.loadingHistory = false;
    dividerTop = 400; // off centre, in a list with nowhere to scroll
    await settle(w);
    const el = w.find('.message-list').element as HTMLElement;
    let tall = 500;
    Object.defineProperty(el, 'scrollHeight', { get: () => tall, configurable: true });
    const into = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
    const frames = async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
    };
    requestScrollToUnread();
    await settle(w);
    await frames();
    const tries = into.mock.calls.length;
    await frames();
    expect(into.mock.calls.length).toBe(tries); // no room: not every frame
    tall = 900;
    await frames();
    expect(into.mock.calls.length).toBe(tries + 1);
  });
});
