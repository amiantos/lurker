// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The traditional layout's nick column (#1405): as wide as the widest nick
// drawn, and grow-only while a buffer is open. happy-dom lays nothing out, so
// the widths of a row's time and nick cells are stubbed; what is under test
// is what the list does with them.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MessageList from './MessageList.vue';
import messageListSource from './MessageList.vue?raw';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useSettingsStore } from '../../stores/settings.js';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let wrapper: VueWrapper | null = null;
let nextId = 1;
// What the stubbed layout reports. (The list is a multi-root component, so
// its scroller is found by class, not taken as the wrapper's element.)
let tracks = '';
let fontSize = '14px';

function line(nick: string, target = '#chan', bufferId = 9) {
  const id = nextId++;
  return {
    id,
    networkId: 1,
    bufferId,
    target,
    type: 'message',
    nick,
    text: 'hello',
    time: new Date(Date.UTC(2026, 10, 28, 12, id)).toISOString(),
    self: false,
  };
}

function open(target: string, bufferId: number, messages: Record<string, unknown>[]) {
  const b = useBuffersStore().ensure(1, target, bufferId);
  b.messages = messages as never;
  b.joined = true;
  b.hasMoreOlder = false;
  b.lastReadId = 999;
  useNetworksStore().activeKey = `1::${target}`;
  return b;
}

const timeFloor = (w: VueWrapper) =>
  (w.find('.message-list').element as HTMLElement).style.getPropertyValue('--time-col-floor');
const floor = (w: VueWrapper) =>
  (w.find('.message-list').element as HTMLElement).style.getPropertyValue('--nick-col-floor');

// The other half of the floor: the list's grid has to read the property the
// script writes, and nothing else may hold the column open. No layout here to
// measure it with, so the stylesheet's own words.
describe('MessageList — the nick column in the stylesheet', () => {
  const css = messageListSource.split('<style scoped>')[1].replace(/\s+/g, ' ');

  it("floors the column at the measured width or the reader's minimum, and nothing wider", () => {
    expect(css).toContain(
      'grid-template-columns: minmax(var(--time-col-floor, 0px), max-content) minmax(max(var(--nick-col-floor, 0px), var(--nick-col-min, 0px)), max-content) minmax(0, 1fr);',
    );
    // A row is a grid of its own: Safari lays every subgrid row out again
    // for each row added (#1639).
    expect(css).not.toContain('grid-template-columns: subgrid');
    expect(css).not.toMatch(/minmax\(\d+ch, max-content\)/);
  });

  it("cuts a cell at the reader's maximum only while one is set", () => {
    expect(css).toContain(
      '.message-list.nick-max:not(.compact) .line > .prefix > .prefix-text { min-width: 0; max-width: var(--nick-col-max, none); overflow: hidden; }',
    );
    // A cut nick gives its last character to the `+`, and keeps its padding.
    expect(css).toContain(
      '.message-list.nick-max:not(.compact) .line > .prefix[data-clipped] > .prefix-text { max-width: calc(var(--nick-col-max) - 1ch); }',
    );
    // The mark is a character of the line, hidden until a cell is cut.
    expect(css).toContain('.prefix-more { display: none; }');
    expect(css).toMatch(
      /\.message-list\.nick-max:not\(\.compact\) \.line > \.prefix\[data-clipped\] > \.prefix-more \{ display: block; width: 1ch;/,
    );
  });
});

describe('MessageList — the nick column', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    nextId = 1;
    tracks = '60px 80px 400px';
    fontSize = '14px';
    const real = globalThis.getComputedStyle.bind(globalThis);
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((el: Element) => {
      const cs = real(el);
      if (!el.classList.contains('message-list')) return cs;
      return new Proxy(cs, {
        get: (target, prop) => (prop === 'fontSize' ? fontSize : Reflect.get(target, prop)),
      });
    });
    // A row's cells as the stubbed layout draws them: `tracks` is the time
    // cell's width, then the nick cell's.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      const [time, nick] = tracks.split(' ').map((px) => parseFloat(px));
      const width = this.classList.contains('time')
        ? time
        : this.classList.contains('prefix')
          ? nick
          : 0;
      return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0 } as DOMRect;
    });
    const networks = useNetworksStore();
    networks.networks = [{ id: 1, name: 'testnet' }] as never;
    networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.restoreAllMocks();
  });

  it('keeps the widest the column has been, and never less', async () => {
    const b = open('#chan', 9, [line('bob')]);
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    expect(floor(w)).toBe('80px');

    tracks = '60px 140px 340px';
    b.messages = [...b.messages, line('averylongnickname')] as never;
    await w.vm.$nextTick();
    expect(floor(w)).toBe('140px');

    // The wide nick's row is gone; the column stays.
    tracks = '60px 80px 400px';
    b.messages = [...b.messages.slice(0, 1), line('carol')] as never;
    await w.vm.$nextTick();
    expect(floor(w)).toBe('140px');
  });

  it('keeps the widest the time column has been too', async () => {
    const b = open('#chan', 9, [line('bob')]);
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    expect(timeFloor(w)).toBe('60px');

    tracks = '75px 80px 385px';
    b.messages = [...b.messages, line('carol')] as never;
    await w.vm.$nextTick();
    expect(timeFloor(w)).toBe('75px');
  });

  it('catches a row that grew with nothing drawn', async () => {
    const b = open('#chan', 9, [line('bob')]);
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    expect(floor(w)).toBe('80px');

    // Text zoom, a late font: the rows are wider and nothing said so. The
    // next look, whatever it is for, finds them.
    tracks = '60px 95px';
    b.messages = [...b.messages] as never;
    await w.vm.$nextTick();
    expect(floor(w)).toBe('95px');
  });

  it('follows the bottom down when a name widens the column with no row drawn', async () => {
    open('#chan', 9, [line('bob')]);
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    await w.vm.$nextTick();
    const el = w.find('.message-list').element as HTMLElement;
    Object.defineProperty(el, 'scrollHeight', { get: () => 900, configurable: true });

    // A display name lands: the cell's text changes, and the lines rewrap.
    tracks = '60px 140px';
    (w.find('.prefix-text').element as HTMLElement).textContent = 'Robert the Long';
    await vi.waitFor(() => expect(floor(w)).toBe('140px'));
    expect(el.scrollTop).toBe(900);
  });

  it('raises nothing while the list has no widths', async () => {
    // A list that is not laid out has no widths.
    tracks = '0px 0px';
    const b = open('#chan', 9, [line('bob')]);
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    expect(floor(w)).toBe('');

    tracks = '60px 80px 400px';
    b.messages = [...b.messages, line('carol')] as never;
    await w.vm.$nextTick();
    expect(floor(w)).toBe('80px');
  });

  it('starts over in another buffer', async () => {
    open('#chan', 9, [line('averylongnickname')]);
    tracks = '60px 140px 340px';
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    expect(floor(w)).toBe('140px');

    tracks = '60px 50px 430px';
    open('#other', 10, [line('al', '#other', 10)]);
    await w.vm.$nextTick();
    await w.vm.$nextTick();
    expect(floor(w)).toBe('50px');
  });

  // A reader scrolled up: the row at the top of their view is `anchor`, and
  // `top` is where the stubbed layout says it sits, asked at each read.
  async function scrolledUpAt(w: VueWrapper, anchorId: number, top: () => number) {
    const scroller = w.find('.message-list');
    const el = scroller.element as HTMLElement;
    const anchor = w.find(`[data-msg-id="${anchorId}"]`).element as HTMLElement;
    Object.defineProperty(anchor, 'offsetTop', { get: top, configurable: true });
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(anchor);
    el.scrollTop = 40;
    await scroller.trigger('wheel', { deltaY: -10 });
    return el;
  }

  it('holds a scrolled-up reader in place when an append moves their row', async () => {
    const b = open('#chan', 9, [line('bob'), line('carol')]);
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    // Once the wider nick's row is drawn, the lines above have rewrapped and
    // the reader's row is 30px further down.
    const wide = line('averylongnickname');
    const drawn = () => w.find(`[data-msg-id="${wide.id}"]`).exists();
    const el = await scrolledUpAt(w, 2, () => (drawn() ? 130 : 100));

    b.messages = [...b.messages, wide] as never;
    await w.vm.$nextTick();
    await w.vm.$nextTick();
    expect(el.scrollTop).toBe(70);
  });

  it('leaves the scroll position unwritten when the row did not move', async () => {
    const b = open('#chan', 9, [line('bob'), line('carol')]);
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    const el = await scrolledUpAt(w, 2, () => 100);
    let writes = 0;
    let scrollTop = 40;
    Object.defineProperty(el, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        writes += 1;
        scrollTop = v;
      },
      configurable: true,
    });

    b.messages = [...b.messages, line('al')] as never;
    await w.vm.$nextTick();
    await w.vm.$nextTick();
    expect(writes).toBe(0);
  });

  describe('with a maximum set', () => {
    // The stubbed layout, 10px a character and a maximum of 6: a nick's box
    // is as wide as the nick up to the maximum, and one character less once
    // it is cut, the `+` beside it taking that character.
    function stubWidths(w: VueWrapper) {
      for (const text of w.findAll('.line > .prefix > .prefix-text')) {
        const el = text.element as HTMLElement;
        const cell = el.parentElement as HTMLElement;
        const more = el.nextElementSibling as HTMLElement;
        const cut = () => 'clipped' in cell.dataset;
        const natural = () => (el.textContent ?? '').length * 10;
        Object.defineProperty(el, 'scrollWidth', { get: natural, configurable: true });
        Object.defineProperty(el, 'clientWidth', {
          get: () => Math.min(natural(), cut() ? 50 : 60),
          configurable: true,
        });
        Object.defineProperty(more, 'offsetWidth', {
          get: () => (cut() ? 10 : 0),
          configurable: true,
        });
      }
    }
    const marked = (w: VueWrapper, id: number) =>
      'clipped' in (w.find(`[data-msg-id="${id}"] > .prefix`).element as HTMLElement).dataset;

    it('marks the nicks it cut short, and only those', async () => {
      useSettingsStore().values['look.message.traditional.nick_column_max'] = 6;
      const b = open('#chan', 9, [line('bob'), line('averylongnickname')]);
      const w = (wrapper = mount(MessageList, { attachTo: document.body }));
      await w.vm.$nextTick();
      expect(w.find('.message-list').classes()).toContain('nick-max');
      stubWidths(w);

      b.messages = [...b.messages, line('carol')] as never;
      await w.vm.$nextTick();
      expect(marked(w, 1)).toBe(false);
      expect(marked(w, 2)).toBe(true);
      // Every cell carries the mark's character; the stylesheet shows it on
      // the cut ones.
      expect(w.find('[data-msg-id="2"] > .prefix > .prefix-more').text()).toBe('+');
    });

    it('lets go of a cut nick that comes to fit exactly', async () => {
      useSettingsStore().values['look.message.traditional.nick_column_max'] = 6;
      const long = line('sevench');
      const b = open('#chan', 9, [long]);
      const w = (wrapper = mount(MessageList, { attachTo: document.body }));
      await w.vm.$nextTick();
      stubWidths(w);
      b.messages = [...b.messages, line('bob')] as never;
      await w.vm.$nextTick();
      expect(marked(w, long.id)).toBe(true);

      // Six characters now: exactly the maximum, so nothing is cut.
      (w.find(`[data-msg-id="${long.id}"] .prefix-text`).element as HTMLElement).textContent =
        'sixchr';
      b.messages = [...b.messages, line('carol')] as never;
      await w.vm.$nextTick();
      expect(marked(w, long.id)).toBe(false);
    });

    it('marks nothing, and measures the column again, once the maximum is lifted', async () => {
      const settings = useSettingsStore();
      settings.values['look.message.traditional.nick_column_max'] = 6;
      open('#chan', 9, [line('bob')]);
      const w = (wrapper = mount(MessageList, { attachTo: document.body }));
      await w.vm.$nextTick();
      expect(floor(w)).toBe('80px');

      tracks = '60px 140px 340px';
      settings.values['look.message.traditional.nick_column_max'] = 0;
      await w.vm.$nextTick();
      await w.vm.$nextTick();
      await w.vm.$nextTick();
      expect(w.find('.message-list').classes()).not.toContain('nick-max');
      expect(w.find('.prefix-more').exists()).toBe(false);
      expect(floor(w)).toBe('140px');
    });
  });

  it('measures again when the font changes', async () => {
    const b = open('#chan', 9, [line('bob')]);
    const w = (wrapper = mount(MessageList, { attachTo: document.body }));
    await w.vm.$nextTick();
    expect(floor(w)).toBe('80px');

    fontSize = '10px';
    tracks = '45px 60px 435px';
    b.messages = [...b.messages, line('carol')] as never;
    await w.vm.$nextTick();
    await w.vm.$nextTick();
    await w.vm.$nextTick();
    expect(floor(w)).toBe('60px');
  });
});
