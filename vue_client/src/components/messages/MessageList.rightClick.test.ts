// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Right-click in the message list (#1710).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, h, nextTick, type App } from 'vue';
import MessageList from './MessageList.vue';
import ContextMenu from '../ContextMenu.vue';
import { useContextMenu } from '../../composables/useContextMenu.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useSettingsStore } from '../../stores/settings.js';
import { announced } from '../../test-utils/announceBuffers.js';

vi.mock('../../composables/useViewport.js', async () => {
  const { ref } = await import('vue');
  const state = { isMobile: ref(false), canHover: ref(true) };
  return { useViewport: () => state };
});
vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

function line(id: number, nick: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    networkId: 1,
    bufferId: 9,
    target: '#chan',
    type: 'message',
    nick,
    text,
    time: new Date(Date.UTC(2026, 9, 8, 12, id, 0)).toISOString(),
    ...extra,
  };
}

const menu = useContextMenu();
const labels = () => menu.state.items.map((i) => i.label);
let app: App | null = null;
let host: HTMLElement;

const settle = async () => {
  await nextTick();
  await nextTick();
};
const row = (id: number) => host.querySelector(`[data-msg-id="${id}"]`)!;
const body = (id: number) => row(id).querySelector('.body')!;

function select(el: Element): void {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}
// No layout here: the selection's box is wherever a test puts it.
let selectionBox = new DOMRect(0, 0, 0, 0);
const selected = () => !window.getSelection()!.isCollapsed;

// `between` is what the browser does between the press and the menu event.
// Returns true when the browser's own menu would show.
async function rightClick(
  el: Element,
  { x = 50, y = 60, pointerType = 'mouse', between = () => {} } = {},
): Promise<boolean> {
  const touch = pointerType === 'touch';
  el.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      button: touch ? 0 : 2,
      pointerType,
      clientX: x,
      clientY: y,
    }),
  );
  await settle();
  between();
  const e = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: x,
    clientY: y,
  });
  el.dispatchEvent(e);
  await settle();
  return !e.defaultPrevented;
}

// A press and its click, by a mouse or a finger.
async function click(el: Element, pointerType: 'mouse' | 'touch'): Promise<void> {
  el.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, pointerType, clientX: 10, clientY: 10 }),
  );
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
  await settle();
}

describe('MessageList: right-click', () => {
  beforeEach(async () => {
    selectionBox = new DOMRect(40, 50, 40, 20);
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(
      () => [selectionBox] as unknown as DOMRectList,
    );
    const pinia = createPinia();
    setActivePinia(pinia);
    const networks = useNetworksStore();
    networks.networks = [{ id: 1, name: 'testnet' }] as never;
    networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
    const b = useBuffersStore().ensure(1, '#chan', 9);
    b.messages = [
      line(1, 'alice', 'one'),
      line(2, 'bob', 'alice: see https://example.com/page'),
      line(3, 'carol', '', { type: 'topic', text: 'a new topic' }),
    ] as never;
    b.members = [
      { nick: 'alice', modes: [], away: false },
      { nick: 'bob', modes: [], away: false },
    ] as never;
    b.joined = true;
    b.hasMoreOlder = false;
    b.lastReadId = 999;
    networks.activeKey = announced(1, '#chan').key;
    host = document.createElement('div');
    document.body.appendChild(host);
    app = createApp({ render: () => [h(MessageList), h(ContextMenu)] });
    app.use(pinia);
    app.mount(host);
    await settle();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    menu.close();
    window.getSelection()?.removeAllRanges();
    app?.unmount();
    host.remove();
    app = null;
  });

  it('opens the message menu at the pointer, hover bar on or off', async () => {
    for (const bar of [true, false]) {
      useSettingsStore().values['look.message.hover_actions'] = bar;
      await settle();
      expect(await rightClick(body(1))).toBe(false);
      expect(menu.state).toMatchObject({ open: true, x: 50, y: 60 });
      expect(labels()).toContain('Reply to alice');
      expect(row(1).classList.contains('selected')).toBe(true);
      menu.close();
      await settle();
    }
  });

  it('moves with a second right-click on the same line', async () => {
    await rightClick(body(1));
    await rightClick(body(1), { x: 120, y: 90 });
    expect(menu.state).toMatchObject({ open: true, x: 120, y: 90 });
    expect(document.querySelector<HTMLElement>('.context-menu')!.style.left).toBe('120px');
  });

  // A mouse has the right click (#1724).
  it('opens nothing on a plain mouse click, hover bar on or off', async () => {
    for (const bar of [true, false]) {
      useSettingsStore().values['look.message.hover_actions'] = bar;
      await settle();
      await click(body(1), 'mouse');
      expect(menu.state.open).toBe(false);
    }
  });

  it('opens on a pen tap', async () => {
    body(1).dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerType: 'pen', clientX: 10 }),
    );
    body(1).dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
    await settle();
    expect(menu.state.open).toBe(true);
  });

  // Assistive tech: nothing was pressed.
  it('opens on a click with no press before it', async () => {
    body(1).dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
    await settle();
    expect(menu.state.open).toBe(true);
    menu.close();
    await settle();
    // Also after the mouse was used: its press is not this click's.
    await click(body(2), 'mouse');
    expect(menu.state.open).toBe(false);
    body(1).dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
    await settle();
    expect(menu.state.open).toBe(true);
  });

  // On a touchscreen laptop: the press is spared as the trigger's own.
  it('closes a menu a tap opened when the mouse clicks the same line', async () => {
    await click(body(1), 'touch');
    expect(menu.state.open).toBe(true);
    await click(body(1), 'mouse');
    expect(menu.state.open).toBe(false);
  });

  // A tap's menu is not closed by a press on its own line.
  it('moves a menu a tap opened', async () => {
    await click(body(1), 'touch');
    expect(menu.state).toMatchObject({ open: true, x: 10 });
    await rightClick(body(1), { x: 120, y: 90 });
    expect(document.querySelector<HTMLElement>('.context-menu')!.style.left).toBe('120px');
  });

  it('leaves selected text to the browser', async () => {
    select(body(1));
    expect(await rightClick(body(1))).toBe(true);
    expect(menu.state.open).toBe(false);
    expect(selected()).toBe(true);
  });

  // Such as the link the browser's own menu leaves selected on a Mac.
  it('opens away from what is selected, and drops the selection', async () => {
    select(row(2).querySelector('a')!);
    expect(await rightClick(body(1), { x: 50, y: 200 })).toBe(false);
    expect(menu.state.open).toBe(true);
    expect(selected()).toBe(false);
  });

  // Safari and Chrome on a Mac, before they send `contextmenu`.
  it('is not put off by the word the right click itself selects', async () => {
    expect(await rightClick(body(1), { between: () => select(body(1)) })).toBe(false);
    expect(menu.state.open).toBe(true);
    expect(selected()).toBe(false);
  });

  // The keyboard's menu key sends no press: what is selected now is the user's.
  it('asks again for a menu that no press came before', async () => {
    await rightClick(body(1));
    menu.close();
    select(body(1));
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    body(1).dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });

  it('leaves links to the browser', async () => {
    expect(await rightClick(row(2).querySelector('a')!)).toBe(true);
    expect(menu.state.open).toBe(false);
  });

  it('puts away a menu the same line had open before the browser shows its own', async () => {
    await click(body(2), 'touch');
    expect(menu.state.open).toBe(true);
    expect(await rightClick(row(2).querySelector('a')!)).toBe(true);
    expect(menu.state.open).toBe(false);
  });

  it('leaves images to the browser', async () => {
    const img = document.createElement('img');
    body(1).appendChild(img);
    expect(await rightClick(img)).toBe(true);
    expect(menu.state.open).toBe(false);
  });

  it('leaves a long press to the browser', async () => {
    expect(await rightClick(body(1), { pointerType: 'touch' })).toBe(true);
    expect(menu.state.open).toBe(false);
  });

  it('leaves a line with no actions to the browser', async () => {
    expect(await rightClick(body(3))).toBe(true);
    expect(menu.state.open).toBe(false);
  });

  it("opens the nick's own menu on an author, a mention and an event's nick", async () => {
    const nicks = [
      row(1).querySelector('.nick-ref.interactive'),
      row(2).querySelector('.msg-nick'),
      row(3).querySelector('.nick-ref.interactive'),
    ];
    for (const nick of nicks) {
      expect(await rightClick(nick!)).toBe(false);
      expect(menu.state).toMatchObject({ open: true, x: 50, y: 60 });
      expect(labels()).toContain('Copy Nickname');
      menu.close();
      await settle();
    }
  });

  it("moves a nick's menu with a second right-click, or after a left click", async () => {
    const nick = row(1).querySelector('.nick-ref.interactive')!;
    const left = () =>
      document.querySelector<HTMLElement>('.context-menu')?.style.left ?? 'no menu';
    await rightClick(nick);
    await rightClick(nick, { x: 70 });
    expect(left()).toBe('70px');
    menu.close();
    await settle();
    nick.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
    await settle();
    expect(left()).toBe('10px');
    await rightClick(nick, { x: 90 });
    expect(left()).toBe('90px');
    menu.close();
    for (const open of [true, false]) {
      nick.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await settle();
      expect(menu.state.open).toBe(open);
    }
  });

  it('leaves a selected nick to the browser', async () => {
    const nick = row(1).querySelector('.nick-ref.interactive')!;
    select(nick);
    expect(await rightClick(nick)).toBe(true);
    expect(menu.state.open).toBe(false);
  });
});
