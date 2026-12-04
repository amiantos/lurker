// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRouter, createWebHistory, type Router } from 'vue-router';
import {
  installOverlayHistory,
  overlayOpened,
  resetOverlayHistoryForTest,
} from './overlayHistory.js';
import { canGoBack } from '../utils/routerBack.js';

const Page = { render: () => null };

let router: Router;

/** Let a history traversal land, and the one that undoes a refused back. */
async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

async function back(): Promise<void> {
  window.history.back();
  await settled();
}

function makeRouter(): Router {
  const made = createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/', component: Page },
      { path: '/buffer/:id', component: Page },
    ],
  });
  installOverlayHistory(made);
  return made;
}

beforeEach(async () => {
  resetOverlayHistoryForTest();
  router = makeRouter();
  await router.push('/');
  await router.push('/buffer/1');
});

afterEach(() => {
  router.options.history.destroy();
});

describe('back with an overlay open', () => {
  it('closes it and stays on the page', async () => {
    const close = vi.fn<() => void>();
    overlayOpened(close);

    await back();

    expect(close).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.path).toBe('/buffer/1');
    expect(window.location.pathname).toBe('/buffer/1');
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

  it('stays put when the overlay will not close', async () => {
    // A modal that is busy saving ignores its close.
    overlayOpened(() => {});

    await back();
    await back();

    expect(router.currentRoute.value.path).toBe('/buffer/1');
  });

  it('leaves forward alone', async () => {
    await back();
    expect(router.currentRoute.value.path).toBe('/');
    const close = vi.fn<() => void>();
    overlayOpened(close);

    window.history.forward();
    await settled();

    expect(close).not.toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe('/buffer/1');
  });

  it('lets a navigation out of the overlay through', async () => {
    const close = vi.fn<() => void>();
    overlayOpened(close);

    await router.push('/buffer/2');

    expect(close).not.toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe('/buffer/2');
  });
});

describe('back once the overlay has gone', () => {
  it('leaves the page in one press', async () => {
    const closed = overlayOpened(vi.fn<() => void>());
    closed();

    await back();

    expect(router.currentRoute.value.path).toBe('/');
  });

  it('is not held by a back the overlay took earlier', async () => {
    let closed = (): void => {};
    closed = overlayOpened(() => closed());
    await back();
    expect(router.currentRoute.value.path).toBe('/buffer/1');

    await back();

    expect(router.currentRoute.value.path).toBe('/');
  });
});

describe('on the first page of a visit', () => {
  it('writes nothing for a menu', async () => {
    router.options.history.destroy();
    resetOverlayHistoryForTest();
    window.history.replaceState(null, '', '/buffer/9');
    router = makeRouter();
    await router.replace('/buffer/9');
    const length = window.history.length;

    overlayOpened(vi.fn<() => void>(), { floor: false });

    expect(window.history.length).toBe(length);
  });

  it('gives back somewhere to land, so the overlay closes there too', async () => {
    // What a cold start looks like to vue-router: an entry with nothing of
    // ours behind it.
    router.options.history.destroy();
    resetOverlayHistoryForTest();
    window.history.replaceState(null, '', '/buffer/9');
    router = makeRouter();
    await router.replace('/buffer/9');
    expect((window.history.state as { back: unknown }).back).toBeNull();
    const length = window.history.length;

    const close = vi.fn<() => void>();
    const closed = overlayOpened(close);
    expect(window.history.length).toBe(length + 1);
    await back();

    expect(close).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/buffer/9');

    // What the in-app back arrows read: the copy is not somewhere to go.
    expect(canGoBack()).toBe(false);

    // And only once: the next overlay finds something behind it already.
    closed();
    overlayOpened(vi.fn<() => void>());
    expect(window.history.length).toBe(length + 1);
  });
});
