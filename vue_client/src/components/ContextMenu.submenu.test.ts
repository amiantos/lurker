// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// A row with a submenu (#1531): it opens a second menu beside itself, and a
// pick in that menu acts and closes both.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import ContextMenu from './ContextMenu.vue';
import { useContextMenu } from '../composables/useContextMenu.js';

const menu = useContextMenu();
let wrapper: VueWrapper;
const picked = vi.fn<(what: string) => void>();

const panels = () => [...document.querySelectorAll('.context-menu')];
const labels = (panel: Element) =>
  [...panel.querySelectorAll('.item .label')].map((l) => l.textContent);
const row = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.context-menu .item')].find(
    (b) => b.querySelector('.label')?.textContent === label,
  )!;
const flush = async () => {
  await nextTick();
  await nextTick();
};
function pointer(target: Element, type: string, pointerType: string): void {
  const e = new Event(type, { bubbles: type !== 'pointerenter' });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  target.dispatchEvent(e);
}

describe('ContextMenu submenu', () => {
  beforeEach(async () => {
    picked.mockClear();
    wrapper = mount(ContextMenu, { attachTo: document.body });
    menu.open(
      [
        { label: 'Pin', onClick: () => picked('pin') },
        {
          label: 'Category',
          onClick: () => picked('parent'),
          submenu: [
            { label: 'Work', onClick: () => picked('work') },
            { label: 'Play', disabled: true, onClick: () => picked('play') },
            { divider: true },
            { label: 'New Category…', onClick: () => picked('new') },
          ],
        },
        { label: 'Close', onClick: () => picked('close') },
      ],
      10,
      10,
    );
    await flush();
  });
  afterEach(() => {
    menu.close();
    wrapper.unmount();
    vi.useRealTimers();
  });

  it('is shut until its row is clicked, and the row is not an action', async () => {
    expect(panels()).toHaveLength(1);
    expect(row('Category').getAttribute('aria-expanded')).toBe('false');
    row('Category').click();
    await flush();
    expect(panels()).toHaveLength(2);
    expect(labels(panels()[1])).toEqual(['Work', 'Play', 'New Category…']);
    expect(row('Category').getAttribute('aria-expanded')).toBe('true');
    expect(picked).not.toHaveBeenCalled();
    expect(menu.state.open).toBe(true);
    // A second click puts it away.
    row('Category').click();
    await flush();
    expect(panels()).toHaveLength(1);
  });

  it('acts on a pick and closes both menus', async () => {
    row('Category').click();
    await flush();
    row('Play').click();
    expect(picked).not.toHaveBeenCalled();
    row('Work').click();
    await flush();
    expect(picked.mock.calls).toEqual([['work']]);
    expect(panels()).toHaveLength(0);
  });

  it('counts a press in the submenu as inside the menu', async () => {
    row('Category').click();
    await flush();
    pointer(row('Work'), 'pointerdown', 'touch');
    expect(menu.state.open).toBe(true);
    pointer(document.body, 'pointerdown', 'mouse');
    expect(menu.state.open).toBe(false);
  });

  it('opens under a mouse, and waits a moment before another row shuts it', async () => {
    vi.useFakeTimers();
    pointer(row('Category'), 'pointerenter', 'mouse');
    await flush();
    expect(panels()).toHaveLength(2);
    // Across Close on the way to the submenu: still open once there.
    pointer(row('Close'), 'pointerenter', 'mouse');
    pointer(panels()[1], 'pointerenter', 'mouse');
    vi.advanceTimersByTime(1000);
    await flush();
    expect(panels()).toHaveLength(2);
    // Resting on another row shuts it.
    pointer(row('Pin'), 'pointerenter', 'mouse');
    vi.advanceTimersByTime(1000);
    await flush();
    expect(panels()).toHaveLength(1);
  });

  it('does not open under a touch’s own pointerenter: the tap’s click does', async () => {
    pointer(row('Category'), 'pointerenter', 'touch');
    await flush();
    expect(panels()).toHaveLength(1);
    row('Category').click();
    await flush();
    expect(panels()).toHaveLength(2);
  });

  it('backs out one level on Escape', async () => {
    row('Category').click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flush();
    expect(panels()).toHaveLength(1);
    expect(menu.state.open).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(menu.state.open).toBe(false);
  });
});
