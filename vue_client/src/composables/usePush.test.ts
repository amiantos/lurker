// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, afterEach, vi } from 'vitest';
import { subscribeErrorMessage } from './usePush.js';

// What Chrome rejects pushManager.subscribe() with when Google's push service
// is unreachable. A DOMException is an Error with its own `name`.
function abortError(message: string): Error {
  return new DOMException(message, 'AbortError');
}

describe('subscribeErrorMessage', () => {
  it('explains an AbortError as an unreachable push service, keeping the browser text', () => {
    const msg = subscribeErrorMessage(abortError('Registration failed - push service error'));
    expect(msg).toContain("couldn't reach its push service");
    expect(msg).toContain('DNS filter');
    expect(msg).toContain('(Registration failed - push service error)');
  });

  it('points Brave at its own setting', () => {
    const msg = subscribeErrorMessage(abortError('Registration failed - push service error'), true);
    expect(msg).toContain('Use Google services for push messaging');
    expect(msg).not.toContain('DNS filter');
  });

  it('omits the parenthetical when the browser gave no text', () => {
    expect(subscribeErrorMessage(abortError(''))).toMatch(/blocking it\.$/);
  });

  it('passes any other error through untouched', () => {
    const err = new DOMException('Registration failed - permission denied', 'NotAllowedError');
    expect(subscribeErrorMessage(err)).toBe('Registration failed - permission denied');
    expect(subscribeErrorMessage(new Error('boom'))).toBe('boom');
  });

  it('falls back when there is nothing to show', () => {
    expect(subscribeErrorMessage(undefined)).toBe('failed to enable');
  });
});

// Whether a push reaches this browser, which is what lets a hidden tab stay
// silent. Each case loads a fresh module against a stubbed browser: `endpoint`
// is the browser's own subscription (null for none), `present` / `enabled` the
// server's answer about it (an Error for a failed request).
describe('pushReachesThisBrowser', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function load(
    opts: {
      permission?: string;
      endpoint?: string | null;
      present?: boolean | Error;
      enabled?: boolean;
      supported?: boolean;
    } = {},
  ) {
    vi.resetModules();
    // Mutable: another tab can subscribe or unsubscribe this browser.
    const browser = {
      endpoint: opts.endpoint === undefined ? 'https://push.example/abc' : opts.endpoint,
      lookupFails: false,
    };
    const subFor = (endpoint: string) => ({
      endpoint,
      toJSON: () => ({ endpoint, keys: {} }),
      unsubscribe: async () => {
        browser.endpoint = null;
        return true;
      },
    });
    const reg = {
      pushManager: {
        getSubscription: async () => {
          if (browser.lookupFails) throw new Error('lookup failed');
          return browser.endpoint ? subFor(browser.endpoint) : null;
        },
        subscribe: async () => {
          browser.endpoint ??= 'https://push.example/new';
          return subFor(browser.endpoint);
        },
      },
    };
    // Held heartbeat replies, for the cases about one landing late.
    const server = { present: opts.present, hold: null as Promise<void> | null };
    const api = vi.fn<(path: string) => Promise<unknown>>(async (path: string) => {
      if (path === '/api/push/heartbeat') {
        const { present } = server;
        if (server.hold) await server.hold;
        if (present instanceof Error) throw present;
        return { ok: true, present: present ?? true, enabled: opts.enabled ?? present ?? true };
      }
      if (path === '/api/push/config') return { publicKey: 'AAAA' };
      return {};
    });
    vi.doMock('../api.js', () => ({ api }));
    const serviceWorker = {
      register: async () => reg,
      ready: Promise.resolve(reg),
      getRegistration: async () => reg,
      addEventListener: () => {},
    };
    vi.stubGlobal('navigator', opts.supported === false ? {} : { serviceWorker, userAgent: 't' });
    vi.stubGlobal('Notification', {
      permission: opts.permission ?? 'granted',
      requestPermission: async () => opts.permission ?? 'granted',
    });
    vi.stubGlobal('window', { PushManager: class {}, Notification: {} });
    const listeners: (() => void)[] = [];
    const doc = {
      hidden: false,
      addEventListener: (_type: string, fn: () => void) => listeners.push(fn),
    };
    vi.stubGlobal('document', doc);
    const hide = () => {
      doc.hidden = true;
      for (const fn of listeners) fn();
    };
    const mod = await import('./usePush.js');
    return { ...mod, api, browser, server, hide };
  }

  // registerSW starts the heartbeat without waiting on it.
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const heartbeats = (api: { mock: { calls: unknown[][] } }) =>
    api.mock.calls.filter(([path]) => path === '/api/push/heartbeat').length;

  it('is not known for a subscription the server has not answered for, and asks', async () => {
    const { pushReachesThisBrowser, api } = await load();
    expect(await pushReachesThisBrowser()).toBeNull();
    await settle();
    expect(heartbeats(api)).toBe(1);
    expect(await pushReachesThisBrowser()).toBe(true);
  });

  it('is true once the server says it delivers to this subscription', async () => {
    const { pushReachesThisBrowser, registerSW } = await load({ present: true });
    await registerSW();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(true);
  });

  it('is false when the server does not hold it', async () => {
    const { pushReachesThisBrowser, registerSW } = await load({ present: false });
    await registerSW();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(false);
  });

  it('is false when the server holds it but has stopped delivering to it', async () => {
    const { pushReachesThisBrowser, registerSW } = await load({ present: true, enabled: false });
    await registerSW();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(false);
  });

  it('is false when the browser has no subscription, without asking the server', async () => {
    const { pushReachesThisBrowser, registerSW, api } = await load({ endpoint: null });
    await registerSW();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(false);
    expect(api).not.toHaveBeenCalled();
  });

  it('is not known when the browser cannot be asked', async () => {
    const { pushReachesThisBrowser, registerSW, browser } = await load();
    await registerSW();
    await settle();
    browser.lookupFails = true;
    expect(await pushReachesThisBrowser()).toBeNull();
  });

  it('stays unknown when the request fails, and asks again when the tab is hidden', async () => {
    const { pushReachesThisBrowser, registerSW, server, hide } = await load({
      present: new Error('offline'),
    });
    await registerSW();
    await settle();
    server.present = true;
    hide();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(true);
  });

  it('hears on the next hide that the server dropped the subscription', async () => {
    const { pushReachesThisBrowser, registerSW, server, hide } = await load();
    await registerSW();
    await settle();
    server.present = false;
    hide();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(false);
  });

  it('is false without the notification permission, whatever the server holds', async () => {
    const { pushReachesThisBrowser, registerSW } = await load({ permission: 'denied' });
    await registerSW();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(false);
  });

  it('is false where push is not supported', async () => {
    const { pushReachesThisBrowser } = await load({ supported: false });
    expect(await pushReachesThisBrowser()).toBe(false);
  });

  it('follows enable and disable', async () => {
    const { pushReachesThisBrowser, registerSW, enable, disable } = await load({ present: false });
    await registerSW();
    await settle();
    await enable();
    expect(await pushReachesThisBrowser()).toBe(true);
    await disable();
    expect(await pushReachesThisBrowser()).toBe(false);
  });

  it('sees push turned off, or on, from another tab', async () => {
    const { pushReachesThisBrowser, registerSW, browser } = await load();
    await registerSW();
    await settle();
    browser.endpoint = null;
    expect(await pushReachesThisBrowser()).toBe(false);
    // A new subscription is one the server has not answered for yet.
    browser.endpoint = 'https://push.example/other-tab';
    expect(await pushReachesThisBrowser()).toBeNull();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(true);
  });

  it('drops a heartbeat answer that lands after enable', async () => {
    const { pushReachesThisBrowser, registerSW, enable, server } = await load({ present: false });
    let release!: () => void;
    server.hold = new Promise<void>((r) => (release = r));
    await registerSW();
    await settle();
    await enable();
    release();
    await settle();
    expect(await pushReachesThisBrowser()).toBe(true);
  });

  it('asks again for the next session, and drops the last one\u2019s late answer', async () => {
    const { pushReachesThisBrowser, registerSW, resetPushState, api, server } = await load();
    let release!: () => void;
    server.hold = new Promise<void>((r) => (release = r));
    await registerSW();
    await settle();
    resetPushState();
    server.present = false;
    release();
    server.hold = null;
    await settle();
    api.mockClear();
    await registerSW();
    await settle();
    expect(heartbeats(api)).toBe(1);
    expect(await pushReachesThisBrowser()).toBe(false);
  });
});
