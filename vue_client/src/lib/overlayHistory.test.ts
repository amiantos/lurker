// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRouter, createWebHistory, type Router } from 'vue-router';
import {
  installOverlayHistory,
  overlayOpened,
  resetOverlayHistoryForTest,
} from './overlayHistory.js';

const Page = { render: () => null };

let router: Router;

/** Let a history traversal land and the timers behind a close run. */
async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

async function back(): Promise<void> {
  window.history.back();
  await settled();
}

beforeEach(async () => {
  resetOverlayHistoryForTest();
  router = createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/', component: Page },
      { path: '/buffer/:id', component: Page },
      { path: '/settings', component: Page },
    ],
  });
  installOverlayHistory(router);
  await router.push('/');
  await router.push('/buffer/1');
});

describe('back closes an open overlay', () => {
  it('closes it and stays on the page', async () => {
    const close = vi.fn<() => void>();
    overlayOpened(close);
    expect(window.location.pathname).toBe('/buffer/1');

    await back();

    expect(close).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/buffer/1');
    expect(router.currentRoute.value.path).toBe('/buffer/1');
  });

  it('closes only the innermost of two', async () => {
    const outer = vi.fn<() => void>();
    const inner = vi.fn<() => void>();
    overlayOpened(outer);
    overlayOpened(inner);

    await back();

    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });
});

describe('an overlay closed some other way', () => {
  it('takes its entry with it, so the next back leaves the page', async () => {
    const closed = overlayOpened(vi.fn<() => void>());
    closed();
    await settled();

    await back();

    expect(router.currentRoute.value.path).toBe('/');
  });

  it('takes both entries when two close together', async () => {
    const a = overlayOpened(vi.fn<() => void>());
    const b = overlayOpened(vi.fn<() => void>());
    b();
    a();
    await settled();

    await back();

    expect(router.currentRoute.value.path).toBe('/');
  });

  it('leaves a sheet that replaced it showing', async () => {
    // One sheet opens another and goes away itself.
    const first = overlayOpened(vi.fn<() => void>());
    const second = vi.fn<() => void>();
    const secondClosed = overlayOpened(second);
    first();
    await settled();
    expect(second).not.toHaveBeenCalled();

    // And when that one closes, both entries go.
    secondClosed();
    await settled();
    await back();
    expect(router.currentRoute.value.path).toBe('/');
  });
});

describe('navigating out of an overlay', () => {
  it('lands on the page chosen, with the old page one back', async () => {
    // A search result tapped: the sheet closes and the app navigates, in the
    // same tick.
    const closed = overlayOpened(vi.fn<() => void>());
    closed();
    await router.push('/buffer/2');
    await settled();

    expect(router.currentRoute.value.path).toBe('/buffer/2');
    expect(window.location.pathname).toBe('/buffer/2');

    await back();
    expect(router.currentRoute.value.path).toBe('/buffer/1');
    await back();
    expect(router.currentRoute.value.path).toBe('/');
  });

  it('does the same when the navigation starts a moment after the close', async () => {
    const closed = overlayOpened(vi.fn<() => void>());
    closed();
    // Past the close's own timer, with its pop possibly still on the way.
    await new Promise((r) => setTimeout(r, 0));
    await router.push('/buffer/2');
    await settled();

    expect(router.currentRoute.value.path).toBe('/buffer/2');
    await back();
    expect(router.currentRoute.value.path).toBe('/buffer/1');
  });

  it('a sheet still open when the page changes under it closes on the way back', async () => {
    const close = vi.fn<() => void>();
    overlayOpened(close);
    await router.push('/buffer/2');
    expect(close).not.toHaveBeenCalled();

    await back();
    // Back onto the sheet's own entry: it is still showing, so nothing closes.
    expect(close).not.toHaveBeenCalled();
    await back();
    expect(close).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.path).toBe('/buffer/1');
  });
});
