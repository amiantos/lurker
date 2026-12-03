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

async function install() {
  vi.resetModules();
  const mod = await import('./useVisualViewport.js');
  mod.installVisualViewport();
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
