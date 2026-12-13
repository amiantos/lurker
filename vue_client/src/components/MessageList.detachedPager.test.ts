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
});
