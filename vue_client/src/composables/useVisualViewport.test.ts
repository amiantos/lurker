// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The document-scroll guard. happy-dom lays nothing out, so the layout
// viewport's size and the document's scroll offset are stood in for here; the
// module keeps one install per page, so each test loads it fresh.

let size = { width: 382, height: 580 };
let page = { scrollTop: 0 };
let field: HTMLTextAreaElement;

// Every listener an install adds, so afterEach can take them off again: a
// guard left over from an earlier test would go on acting on this one's page.
type Listener = Parameters<EventTarget['addEventListener']>;
const added: Array<[EventTarget, ...Listener]> = [];

async function install() {
  vi.resetModules();
  const mod = await import('./useVisualViewport.js');
  const targets: EventTarget[] = [window, document];
  if (window.visualViewport) targets.push(window.visualViewport);
  const spies = targets.map((target) => {
    const add = target.addEventListener.bind(target);
    return vi
      .spyOn(target, 'addEventListener')
      .mockImplementation((...[type, fn, opts]: Listener) => {
        added.push([target, type, fn, opts]);
        add(type, fn, opts);
      });
  });
  mod.installVisualViewport();
  for (const spy of spies) spy.mockRestore();
}

// Any of the signals the module listens to; resize is the plainest.
function signal() {
  window.dispatchEvent(new Event('resize'));
}

function openKeyboard(layoutHeight: number) {
  field.focus();
  size.height = layoutHeight;
}

beforeEach(() => {
  size = { width: 382, height: 580 };
  page = { scrollTop: 0 };
  const root = document.documentElement;
  vi.spyOn(root, 'clientWidth', 'get').mockImplementation(() => size.width);
  vi.spyOn(root, 'clientHeight', 'get').mockImplementation(() => size.height);
  vi.spyOn(document, 'scrollingElement', 'get').mockImplementation(() => page as Element);
  field = document.createElement('textarea');
  document.body.appendChild(field);
});

afterEach(() => {
  for (const [target, type, fn, opts] of added.splice(0)) {
    target.removeEventListener(type, fn, opts);
  }
  field.remove();
  vi.restoreAllMocks();
});

describe('document-scroll guard', () => {
  it('snaps a scrolled document home with the keyboard down', async () => {
    await install();
    page.scrollTop = 98;
    signal();

    expect(page.scrollTop).toBe(0);
  });

  it('snaps it home with the keyboard up, once the layout viewport has shrunk for it', async () => {
    // #1592: iOS Safari in a tab. The shell already ends at the keyboard, and
    // Safari scrolls the page up anyway.
    await install();
    openKeyboard(272);
    page.scrollTop = 98;
    signal();

    expect(page.scrollTop).toBe(0);
  });

  it('leaves the scroll alone with the keyboard up over a full-height layout viewport', async () => {
    // The keyboard overlays the page: the scroll is what shows the input bar.
    await install();
    openKeyboard(580);
    page.scrollTop = 98;
    signal();

    expect(page.scrollTop).toBe(98);
  });

  it('does not take a shorter window for the keyboard', async () => {
    // Split screen: the window loses height with the keyboard down, and the
    // keyboard then overlays it.
    await install();
    size.height = 380;
    signal();
    openKeyboard(380);
    page.scrollTop = 98;
    signal();

    expect(page.scrollTop).toBe(98);
  });

  it('snaps a scroll home when the document scrolls, with no other signal', async () => {
    await install();
    openKeyboard(272);
    page.scrollTop = 98;
    window.dispatchEvent(new Event('scroll'));

    expect(page.scrollTop).toBe(0);
  });

  it('does not take a rotation for the keyboard', async () => {
    // Landscape is shorter than portrait by more than a keyboard, with nothing
    // shrunk at all.
    await install();
    field.focus();
    size = { width: 800, height: 350 };
    page.scrollTop = 98;
    signal();

    expect(page.scrollTop).toBe(98);
  });
});
