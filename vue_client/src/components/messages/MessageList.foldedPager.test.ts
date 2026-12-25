// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Scrolling down a detached slice where joins and parts fold: 500 rows can draw
// five lines, so what goes and what is asked for follows what is drawn. As in
// MessageList.detachedPager.test.ts, the layout is stubbed.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MessageList from './MessageList.vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useScrollState } from '../../composables/useScrollState.js';
import { previewRevision } from '../../composables/useLinkPreview.js';
import { socketSend } from '../../composables/useSocket.js';

vi.mock('../../composables/useSocket.js', () => ({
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

async function settle(w: VueWrapper) {
  for (let i = 0; i < 4; i++) await w.vm.$nextTick();
}

describe('MessageList — scrolling down through folded joins', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.restoreAllMocks();
  });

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

  it('holds the reader when a line fetched late stays first', async () => {
    const { b, w, el } = await atFoot(20, 9500);
    // Drawn first by its time, and held among the newest by its id.
    const late = { ...line(700), time: line(1).time };
    b.messages = [...lines(201, 699), late] as never;
    await settle(w);
    // Laid out in the order drawn.
    const rows = () => [...el.querySelectorAll('[data-msg-id]')];
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === el) return { top: 0, bottom: 500, left: 0, width: 100 } as DOMRect;
      const top = rows().indexOf(this) * 20 - el.scrollTop;
      return { top, bottom: top + 20 } as DOMRect;
    });
    el.scrollTop = 9500;
    useBuffersStore().appendHistory(1, '#chan', lines(701, 950) as never, true, undefined);
    await settle(w);
    const went = 750 - b.messages.length;
    expect(went).toBeGreaterThan(200);
    expect((b.messages.at(0) as { id: number }).id).toBe(201 + went);
    expect(el.scrollTop).toBe(9500 - went * 20);
  });

  it('still follows when the last page leaves the reader at the foot', async () => {
    const { b, w } = await atFoot(1, 0);
    await w.find('.message-list').trigger('scroll');
    await w.find('.message-list').trigger('scroll');
    expect(useScrollState().stuckToBottom.value).toBe(true);
    useBuffersStore().appendHistory(1, '#chan', lines(701, 702) as never, false, undefined);
    await settle(w);
    expect(b.messages.at(-1)!.id).toBe(702);
    expect(useScrollState().stuckToBottom.value).toBe(true);
  });

  it('goes on to newer lines when the older ones do not fill the screen', async () => {
    const { b, w, el } = await atFoot(0.5, 0); // 500 rows, half a screen
    b.hasMoreNewer = true;
    useBuffersStore().appendHistory(1, '#chan', lines(701, 702) as never, true, undefined);
    await settle(w);
    // Short of a screen, the older page is asked for first.
    expect(newer()).toHaveLength(0);
    expect(b.loadingHistory).toBe(true);
    useBuffersStore().prependHistory(1, '#chan', lines(199, 200) as never, false, undefined);
    await settle(w);
    expect(el.scrollHeight).toBeLessThan(500);
    expect(newer()).toHaveLength(1);
  });

  it('asks again when a page leaves the reader at the foot of the list', async () => {
    const { w } = await atFoot(1, 0);
    // Two more rows, two more pixels: nowhere to scroll, so no scroll event.
    useBuffersStore().appendHistory(1, '#chan', lines(701, 702) as never, true, undefined);
    await settle(w);
    expect(newer()).toHaveLength(1);
  });
});
