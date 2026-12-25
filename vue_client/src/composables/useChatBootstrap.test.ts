// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { nextTick } from 'vue';

// `connected` must be a real ref: whenReady watches it, and a { value } literal
// never fires the watch, so the deferred "not fired" tests would pass vacuously.
const h = vi.hoisted(() => ({ connected: null as any as { value: boolean } }));
vi.mock('./useSocket.js', async () => {
  const { ref } = await import('vue');
  h.connected = ref(false);
  return { connected: h.connected };
});

import { consumeColdStartJump } from './useChatBootstrap.js';

function installWindow(search: string, pathname = '/', hash = ''): void {
  const loc = { pathname, search, hash };
  (globalThis as any).window = {
    location: loc,
    history: {
      replaceState: (_state: unknown, _title: string, url: string) => {
        const u = new URL(url, 'http://localhost');
        loc.pathname = u.pathname;
        loc.search = u.search;
        loc.hash = u.hash;
      },
    },
  };
}

const currentSearch = (): string => (globalThis as any).window.location.search;

// Stands in for vue-router, mirroring the URL into the installed window.
const replaceCalls: Array<{ query: Record<string, string>; hash?: string }> = [];
const fakeRouter = () =>
  ({
    // The deferred route-form jump re-checks the current route before firing.
    get currentRoute() {
      const loc = (globalThis as any).window.location;
      const m = /^\/buffer\/([^/]+)$/.exec(loc.pathname);
      return { value: { name: m ? 'buffer' : 'chat', params: m ? { id: m[1] } : {} } };
    },
    replace: ({ query, hash }: { query: Record<string, string>; hash?: string }) => {
      replaceCalls.push({ query, hash });
      const qs = new URLSearchParams(query).toString();
      const loc = (globalThis as any).window.location;
      loc.search = qs ? `?${qs}` : '';
      // Like the real router, an absent hash drops the fragment; the hash test
      // depends on it.
      loc.hash = hash ?? '';
      return Promise.resolve();
    },
  }) as any;
const openBuffers = { isOpen: () => true, byId: () => null } as any;
const byIdBuffers = {
  isOpen: () => true,
  byId: (id: number) => (id === 7 ? { networkId: 1, target: '#chan', id: 7 } : null),
} as any;

beforeEach(() => {
  h.connected.value = false;
  replaceCalls.length = 0;
  installWindow('');
});
afterEach(() => {
  delete (globalThis as any).window;
});

describe('consumeColdStartJump — the /buffer/<id> route form', () => {
  it('does not throw on a mangled path', () => {
    h.connected.value = true;
    installWindow('', '/buffer/%');

    // vue-router still matches a bare `%`; decoding it threw URIError inside
    // setup and left the shell unrendered.
    expect(() =>
      consumeColdStartJump(openBuffers, fakeRouter(), vi.fn<(p: unknown) => void>()),
    ).not.toThrow();
  });

  it('does not throw on a non-numeric id', () => {
    h.connected.value = true;
    installWindow('?msg=42', '/buffer/nonsense');
    expect(() =>
      consumeColdStartJump(openBuffers, fakeRouter(), vi.fn<(p: unknown) => void>()),
    ).not.toThrow();
  });

  it('fires the jump for a resolvable buffer route', () => {
    h.connected.value = true;
    installWindow('?msg=42', '/buffer/7');
    const onJump = vi.fn<(payload: unknown) => void>();

    consumeColdStartJump(byIdBuffers, fakeRouter(), onJump);

    expect(onJump).toHaveBeenCalledWith({
      kind: 'jump',
      networkId: 1,
      target: '#chan',
      messageId: 42,
    });
  });

  it('does not jump when the route names a buffer but no message', () => {
    h.connected.value = true;
    installWindow('', '/buffer/7');
    const onJump = vi.fn<(payload: unknown) => void>();

    consumeColdStartJump(byIdBuffers, fakeRouter(), onJump);

    expect(onJump).not.toHaveBeenCalled();
    // Nothing to consume, so no same-location replace either.
    expect(replaceCalls).toHaveLength(0);
  });

  it('carries the launch hash through the strip', () => {
    // router.replace with an absent `hash` drops the fragment, so stripQuery
    // has to pass it explicitly.
    h.connected.value = true;
    installWindow('?msg=42', '/buffer/7', '#x');

    consumeColdStartJump(byIdBuffers, fakeRouter(), vi.fn<(p: unknown) => void>());

    expect(replaceCalls).toHaveLength(1);
    expect((globalThis as any).window.location.hash).toBe('#x');
  });

  it('fires a deferred jump once ready, when the user stayed put', async () => {
    // Proves the harness can fire a deferred jump, so the "dropped" test
    // below is not vacuous.
    let dispose: (() => void) | undefined;
    try {
      h.connected.value = false;
      installWindow('?msg=42', '/buffer/7');
      const onJump = vi.fn<(payload: unknown) => void>();
      dispose = consumeColdStartJump(byIdBuffers, fakeRouter(), onJump);
      expect(onJump).not.toHaveBeenCalled();

      h.connected.value = true;
      await nextTick();

      expect(onJump).toHaveBeenCalledWith({
        kind: 'jump',
        networkId: 1,
        target: '#chan',
        messageId: 42,
      });
    } finally {
      dispose?.();
    }
  });

  it('drops a deferred jump once the user has navigated elsewhere', async () => {
    let dispose: (() => void) | undefined;
    try {
      h.connected.value = false;
      installWindow('?msg=42', '/buffer/7');
      const onJump = vi.fn<(payload: unknown) => void>();
      dispose = consumeColdStartJump(byIdBuffers, fakeRouter(), onJump);
      expect(onJump).not.toHaveBeenCalled();

      // All chat routes share one shell, so the disposer never runs on
      // navigation; only the fire-time route check stops the jump.
      (globalThis as any).window.location.pathname = '/';
      h.connected.value = true;
      await nextTick();

      expect(onJump).not.toHaveBeenCalled();
    } finally {
      dispose?.();
    }
  });
});

describe('consumeColdStartJump', () => {
  it('fires the jump and strips the params when the app is already ready', () => {
    h.connected.value = true;
    installWindow('?net=1&buf=%23chan&msg=42');
    const onJump = vi.fn<(payload: unknown) => void>();

    consumeColdStartJump(openBuffers, fakeRouter(), onJump);

    expect(onJump).toHaveBeenCalledWith({
      kind: 'jump',
      networkId: 1,
      target: '#chan',
      messageId: 42,
    });
    // Consumed so a refresh does not re-jump.
    expect(currentSearch()).toBe('');
  });

  it('passes messageId null for an "open conversation" deep link with no msg', () => {
    h.connected.value = true;
    installWindow('?net=2&buf=alice');
    const onJump = vi.fn<(payload: unknown) => void>();

    consumeColdStartJump(openBuffers, fakeRouter(), onJump);

    expect(onJump).toHaveBeenCalledWith({
      kind: 'jump',
      networkId: 2,
      target: 'alice',
      messageId: null,
    });
  });

  it('treats a non-numeric msg as a null messageId, not NaN', () => {
    h.connected.value = true;
    installWindow('?net=1&buf=%23x&msg=foo');
    const onJump = vi.fn<(payload: unknown) => void>();

    consumeColdStartJump(openBuffers, fakeRouter(), onJump);

    expect(onJump).toHaveBeenCalledWith({
      kind: 'jump',
      networkId: 1,
      target: '#x',
      messageId: null,
    });
  });

  it('strips THROUGH the router, not raw history', () => {
    // A raw replaceState leaves vue-router's recorded location holding ?msg;
    // it lands in history.state.back, and Settings' back replays the jump.
    h.connected.value = true;
    installWindow('?net=1&buf=%23chan&msg=42');
    replaceCalls.length = 0;

    consumeColdStartJump(openBuffers, fakeRouter(), vi.fn<(p: unknown) => void>());

    expect(replaceCalls).toHaveLength(1);
    expect(replaceCalls[0].query).not.toHaveProperty('msg');
  });

  it('does nothing and leaves unrelated params when there is no deep link', () => {
    h.connected.value = true;
    installWindow('?foo=bar');
    const onJump = vi.fn<(payload: unknown) => void>();

    consumeColdStartJump(openBuffers, fakeRouter(), onJump);

    expect(onJump).not.toHaveBeenCalled();
    expect(currentSearch()).toBe('?foo=bar');
  });

  it('captures (strips) the intent but defers the jump until ready', () => {
    vi.useFakeTimers();
    let dispose: (() => void) | undefined;
    try {
      h.connected.value = false;
      installWindow('?net=1&buf=%23chan&msg=42');
      const onJump = vi.fn<(payload: unknown) => void>();

      dispose = consumeColdStartJump(openBuffers, fakeRouter(), onJump);

      expect(onJump).not.toHaveBeenCalled();
      expect(currentSearch()).toBe('');
    } finally {
      // Tears down the deferred watch and timer so they cannot leak into other tests.
      dispose?.();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
