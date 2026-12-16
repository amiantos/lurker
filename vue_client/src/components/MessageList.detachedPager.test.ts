// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The downward pager of a detached slice (#1666): a page of newer rows on a
// full ring evicts older ones above the reader, and reaching the present
// swaps the slice for the live tail. happy-dom lays nothing out, so where a
// row sits and how tall the list is are stubbed; what is under test is where
// the list puts the scroll.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MessageList from './MessageList.vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useScrollState } from '../composables/useScrollState.js';
import { previewRevision } from '../composables/useLinkPreview.js';
import { socketSend } from '../composables/useSocket.js';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let wrapper: VueWrapper | null = null;

function line(id: number) {
  return {
    id,
    networkId: 1,
    bufferId: 9,
    target: '#chan',
    type: 'message',
    nick: 'bob',
    text: 'hello',
    time: new Date(Date.UTC(2026, 10, 28, 12, id)).toISOString(),
    self: false,
  };
}

const lines = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => line(from + i));

// A detached slice of rows 1 to 6, open, with the list 900px tall.
async function slice() {
  const b = useBuffersStore().ensure(1, '#chan', 9);
  b.messages = lines(1, 6) as never;
  b.joined = true;
  b.hasMoreOlder = true;
  b.lastReadId = 999;
  b.detached = true;
  useNetworksStore().activeKey = '1::#chan';
  const w = (wrapper = mount(MessageList, { attachTo: document.body }));
  await w.vm.$nextTick();
  await w.vm.$nextTick();
  const el = w.find('.message-list').element as HTMLElement;
  Object.defineProperty(el, 'scrollHeight', { get: () => 900, configurable: true });
  return { b, w, el };
}

async function settle(w: VueWrapper) {
  for (let i = 0; i < 4; i++) await w.vm.$nextTick();
}

describe('MessageList — the detached downward pager', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.restoreAllMocks();
  });

  it("holds the reader's row when a page evicts rows above it", async () => {
    const { b, w, el } = await slice();
    // The reader's row, 100px down until the two oldest rows are gone, and
    // 40px down after.
    const anchor = w.find('[data-msg-id="5"]').element as HTMLElement;
    const evicted = () => !w.find('[data-msg-id="1"]').exists();
    Object.defineProperty(anchor, 'offsetTop', {
      get: () => (evicted() ? 40 : 100),
      configurable: true,
    });
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(anchor);
    el.scrollTop = 90;

    b.messages = lines(3, 8) as never;
    await settle(w);
    expect(el.scrollTop).toBe(30);
  });

  it('anchors on a kept row when the one at the top of the view is evicted', async () => {
    const { b, w, el } = await slice();
    // A folded run can put the top of the view on a row the page drops.
    const top = w.find('[data-msg-id="2"]').element as HTMLElement;
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(top);
    const kept = w.find('[data-msg-id="3"]').element as HTMLElement;
    const evicted = () => !w.find('[data-msg-id="1"]').exists();
    Object.defineProperty(kept, 'offsetTop', {
      get: () => (evicted() ? 0 : 60),
      configurable: true,
    });
    el.scrollTop = 90;

    b.messages = lines(3, 8) as never;
    await settle(w);
    expect(el.scrollTop).toBe(30);
  });

  describe('reaching the present', () => {
    // The reply to the reattach, as applyLatestReplace lands it.
    function reattach(b: { messages: unknown; detached: boolean }, from: number, to: number) {
      b.messages = lines(from, to) as never;
      b.detached = false;
    }

    it('lands on the live tail when the reply only drops rows above', async () => {
      const { b, w, el } = await slice();
      el.scrollTop = 880;
      await w.find('.message-list').trigger('wheel', { deltaY: -10 });

      reattach(b, 4, 6);
      await settle(w);
      expect(el.scrollTop).toBe(900);
    });

    it("holds the reader's place when the reply brings lines below", async () => {
      const { b, w, el } = await slice();
      el.scrollTop = 880;
      await w.find('.message-list').trigger('wheel', { deltaY: -10 });

      reattach(b, 4, 8);
      await settle(w);
      expect(el.scrollTop).toBe(880);
    });

    it('leaves a reader who scrolled away meanwhile where they are', async () => {
      const { b, w, el } = await slice();
      el.scrollTop = 300;
      await w.find('.message-list').trigger('wheel', { deltaY: -10 });

      reattach(b, 4, 6);
      await settle(w);
      expect(el.scrollTop).toBe(300);
    });
  });

  describe('scrolling back past the ring (#1711)', () => {
    async function scrolledUp() {
      const b = useBuffersStore().ensure(1, '#chan', 9);
      b.messages = lines(201, 700) as never;
      b.oldestId = 201;
      b.joined = true;
      b.hasMoreOlder = true;
      b.lastReadId = 999;
      useNetworksStore().activeKey = '1::#chan';
      const w = (wrapper = mount(MessageList, { attachTo: document.body }));
      await settle(w);
      const el = w.find('.message-list').element as HTMLElement;
      Object.defineProperty(el, 'scrollHeight', { get: () => 9000, configurable: true });
      Object.defineProperty(el, 'clientHeight', { get: () => 500, configurable: true });
      el.scrollTop = 10;
      b.loadingHistory = false; // asked for while there was no layout
      return { b, w, el };
    }

    // Every row this many px tall, below a 500px screen showing row 201 at its top.
    function rowsTall(px: number) {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        const id = Number(this.dataset.msgId ?? this.dataset.consLastId);
        return (id ? { top: (id - 201) * px } : { top: 0, bottom: 500 }) as DOMRect;
      });
    }

    it('drops the newest rows for an older page, not the page', async () => {
      const { b, w } = await scrolledUp();
      rowsTall(20);
      await w.find('.message-list').trigger('wheel', { deltaY: -10 });
      useBuffersStore().prependHistory(1, '#chan', lines(101, 200) as never, true, undefined);
      await settle(w);
      expect(b.messages).toHaveLength(500);
      expect(b.messages[0].id).toBe(101);
      expect(b.detached).toBe(true);
      useBuffersStore().pushLive(line(701) as never);
      expect(b.messages[0].id).toBe(101);
    });

    it('keeps a line fetched late, drawn on screen among older ids', async () => {
      const { b, w } = await scrolledUp();
      // Row 640 is the newest of the drawn rows near the reader.
      const at = (id: number) => (id === 640 ? 205 : id);
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        const id = Number(this.dataset.msgId);
        return (id ? { top: (at(id) - 201) * 20 } : { top: 0, bottom: 500 }) as DOMRect;
      });
      const late = { ...line(640), time: line(205).time };
      b.messages = b.messages.map((m) => (m.id === 640 ? late : m)) as never;
      await settle(w);
      await w.find('.message-list').trigger('wheel', { deltaY: -10 });
      useBuffersStore().prependHistory(1, '#chan', lines(101, 200) as never, true, undefined);
      await settle(w);
      expect(b.detached).toBe(true);
      expect(b.messages[b.messages.length - 1].id).toBe(640);
    });

    it('drops nothing when what is below hardly draws', async () => {
      const { b, w } = await scrolledUp();
      rowsTall(1); // joins folded into a few lines: one screen for 500 rows
      await w.find('.message-list').trigger('wheel', { deltaY: -10 });
      useBuffersStore().prependHistory(1, '#chan', lines(101, 200) as never, true, undefined);
      await settle(w);
      expect(b.messages).toHaveLength(600);
      expect(b.detached).toBe(false);
    });

    it('is not left loading by a page that could not be sent', async () => {
      const { b, w } = await scrolledUp();
      vi.mocked(socketSend).mockClear().mockReturnValue(false);
      vi.useFakeTimers();
      try {
        const list = w.find('.message-list');
        await list.trigger('scroll');
        await list.trigger('scroll');
        vi.advanceTimersByTime(200);
      } finally {
        vi.useRealTimers();
        vi.mocked(socketSend).mockReturnValue(true);
      }
      expect(socketSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'history' }));
      expect(b.loadingHistory).toBe(false);
    });

    it('leaves the tail to a reader who is at it', async () => {
      const { b, w } = await scrolledUp();
      rowsTall(20);
      useBuffersStore().prependHistory(1, '#chan', lines(101, 200) as never, true, undefined);
      await settle(w);
      expect(b.messages[b.messages.length - 1].id).toBe(700);
      expect(b.detached).toBe(false);
    });

    it('keeps the rows near the top of the view when a live line lands', async () => {
      const { b, w, el } = await scrolledUp();
      await w.find('.message-list').trigger('wheel', { deltaY: -10 });
      useBuffersStore().pushLive(line(701) as never);
      expect(b.messages[0].id).toBe(201);
      expect(b.detached).toBe(true);

      // Nor when the newest rows are just below as well: it all stays.
      b.detached = false;
      b.pagedAway = false;
      b.loadingHistory = false;
      Object.defineProperty(el, 'scrollHeight', { get: () => 900, configurable: true });
      useBuffersStore().pushLive(line(702) as never);
      expect(b.messages[0].id).toBe(201);
      expect(b.detached).toBe(false);
      b.messages = lines(201, 700) as never;
      Object.defineProperty(el, 'scrollHeight', { get: () => 9000, configurable: true });

      // Further down there is room for the ring to turn.
      b.detached = false;
      b.pagedAway = false;
      b.loadingHistory = false;
      el.scrollTop = 5000;
      await settle(w);
      tallRows(b, el, 20);
      useBuffersStore().pushLive(line(702) as never);
      expect(b.messages[0].id).toBe(202);
      expect(b.detached).toBe(false);
    });

    // As laid out: every row `px` tall, scrolled by what the list is.
    function tallRows(b: { messages: { id?: number | null }[] }, el: HTMLElement, px: number) {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this === el) return { top: 0, bottom: 500, left: 0, width: 100 } as DOMRect;
        const first = b.messages[0].id as number;
        const top = ((Number(this.dataset.msgId) || first - 1) - first) * px - el.scrollTop;
        return { top, bottom: top + px } as DOMRect;
      });
    }

    it('keeps what fills the screen at the live tail, however many joins it takes', async () => {
      const { b, w, el } = await scrolledUp();
      const buffers = useBuffersStore();
      // Pinned, 500 rows drawing less than two screens above the reader.
      Object.defineProperty(el, 'scrollHeight', { get: () => 600, configurable: true });
      el.scrollTop = 100;
      await w.find('.message-list').trigger('scroll');
      await w.find('.message-list').trigger('scroll');
      expect(useScrollState().stuckToBottom.value).toBe(true);
      tallRows(b, el, 1);
      for (let id = 701; id <= 1400; id++) buffers.pushLive(line(id) as never);
      expect(b.messages).toHaveLength(1200);
      expect(b.detached).toBe(false);
      await settle(w);

      // Up to a point: one line of a run that never ends is enough.
      for (let id = 1401; id <= 3300; id++) buffers.pushLive(line(id) as never);
      expect(b.messages).toHaveLength(2000);
      expect(b.messages.at(-1)!.id).toBe(3300);

      // Older pages on top of it go in one, not a row a line.
      b.messages.unshift(...(Array.from({ length: 250 }, (_, i) => line(1051 + i)) as never[]));
      buffers.pushLive(line(3301) as never);
      expect(b.messages).toHaveLength(2000);
    });

    it('holding its limit at the live tail, asks for older lines only for a reader', async () => {
      const { b, w, el } = await scrolledUp();
      // 2000 joins in one line: nothing to scroll.
      Object.defineProperty(el, 'scrollHeight', { get: () => 500, configurable: true });
      el.scrollTop = 0;
      b.messages = lines(701, 2700) as never;
      b.oldestId = 701;
      b.hasMoreOlder = true;
      b.loadingHistory = false;
      await settle(w);
      const older = () =>
        vi.mocked(socketSend).mock.calls.filter(([m]) => (m as { before?: number }).before);
      const list = w.find('.message-list');
      for (const act of ['wheel', 'touchmove']) {
        b.loadingHistory = false;
        vi.useFakeTimers();
        try {
          await list.trigger('scroll');
          await list.trigger('scroll');
          vi.mocked(socketSend).mockClear();
          vi.advanceTimersByTime(200);
        } finally {
          vi.useRealTimers();
        }
        expect(useScrollState().stuckToBottom.value).toBe(true);
        expect(older()).toHaveLength(0);
        await list.trigger(act, { deltaY: -10 });
        expect(older()).toHaveLength(1);
      }
    });

    it('drops only what is well above the live tail, in one burst or many', async () => {
      const { b, w, el } = await scrolledUp();
      const buffers = useBuffersStore();
      Object.defineProperty(el, 'scrollHeight', { get: () => 2000, configurable: true });
      el.scrollTop = 1500;
      await w.find('.message-list').trigger('scroll');
      await w.find('.message-list').trigger('scroll');
      tallRows(b, el, 4); // two screens above is row 326
      for (let id = 701; id <= 1400; id++) buffers.pushLive(line(id) as never);
      expect(b.messages[0].id).toBe(325);
    });
  });

  describe('scrolling down through folded joins', () => {
    // A slice of rows 201 to 700, read at its foot, `px` tall a row.
    async function atFoot(px: number, scrollTop: number) {
      const b = useBuffersStore().ensure(1, '#chan', 9);
      b.messages = lines(201, 700) as never;
      b.oldestId = 201;
      b.newestId = 700;
      b.joined = true;
      b.hasMoreOlder = true;
      b.hasMoreNewer = true;
      b.lastReadId = 999;
      b.detached = true;
      useNetworksStore().activeKey = '1::#chan';
      const w = (wrapper = mount(MessageList, { attachTo: document.body }));
      await settle(w);
      const el = w.find('.message-list').element as HTMLElement;
      const drawn = () => el.querySelectorAll('[data-msg-id]').length;
      Object.defineProperty(el, 'scrollHeight', { get: () => drawn() * px, configurable: true });
      Object.defineProperty(el, 'clientHeight', { get: () => 500, configurable: true });
      el.scrollTop = scrollTop;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this === el) return { top: 0, bottom: 500, left: 0, width: 100 } as DOMRect;
        // The date divider, with no id, is above the first row.
        const id = Number(this.dataset.msgId) || (b.messages[0].id as number) - 1;
        const top = (id - (b.messages[0].id as number)) * px - el.scrollTop;
        return { top, bottom: top + px } as DOMRect;
      });
      b.loadingHistory = false; // asked for while there was no layout
      vi.mocked(socketSend).mockClear();
      return { b, w, el };
    }
    const newer = () =>
      vi.mocked(socketSend).mock.calls.filter(([m]) => (m as { mode?: string }).mode === 'after');

    it('keeps every row while they draw less than the room above the reader', async () => {
      const { b, w } = await atFoot(1, 0);
      useBuffersStore().appendHistory(1, '#chan', lines(701, 950) as never, true, undefined);
      await settle(w);
      expect(b.messages[0].id).toBe(201);
      expect(b.messages).toHaveLength(750);
    });

    it('lets go of the rows far above, and holds the reader where they were', async () => {
      const { b, w, el } = await atFoot(20, 9500);
      useBuffersStore().appendHistory(1, '#chan', lines(701, 950) as never, true, undefined);
      await settle(w);
      // 250 over the ring, all of it well above: two screens is 50 rows.
      expect(b.messages[0].id).toBe(451);
      expect(b.hasMoreOlder).toBe(true);
      // The 250 rows that went stood 5000px tall.
      expect(el.scrollTop).toBe(4500);
      expect(newer()).toHaveLength(0);
    });

    it('does not follow the foot of the list down when a preview lands after a page', async () => {
      const { w, el } = await atFoot(1, 0);
      // At the foot of the rows held, which is where the page is asked for.
      await w.find('.message-list').trigger('scroll'); // takes in the new height
      await w.find('.message-list').trigger('scroll');
      expect(useScrollState().stuckToBottom.value).toBe(true);
      useBuffersStore().appendHistory(1, '#chan', lines(701, 1300) as never, true, undefined);
      await settle(w);
      previewRevision.value++;
      await settle(w);
      expect(el.scrollTop).toBe(0);
      expect(useScrollState().stuckToBottom.value).toBe(false);
    });

    it('does not take the foot of a slice for the live tail when a preview lands', async () => {
      const { w, el } = await atFoot(1, 0);
      await w.find('.message-list').trigger('scroll');
      await w.find('.message-list').trigger('scroll');
      expect(useScrollState().stuckToBottom.value).toBe(true);
      const follow = vi.spyOn(el, 'scrollTop', 'set');
      previewRevision.value++;
      await settle(w);
      expect(follow).not.toHaveBeenCalled();
    });

    it('asks again when a page leaves the reader at the foot of the list', async () => {
      const { w } = await atFoot(1, 0);
      // Two more rows, two more pixels: nowhere to scroll, so no scroll event.
      useBuffersStore().appendHistory(1, '#chan', lines(701, 702) as never, true, undefined);
      await settle(w);
      expect(newer()).toHaveLength(1);
    });
  });
});
