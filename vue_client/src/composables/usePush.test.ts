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
// is the browser's own subscription (null for none), `present` the server's
// answer about it (an Error for a failed request).
describe('pushReachesThisBrowser', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function load(
    opts: {
      permission?: string;
      endpoint?: string | null;
      present?: boolean | Error;
      supported?: boolean;
    } = {},
  ) {
    vi.resetModules();
    const endpoint = opts.endpoint === undefined ? 'https://push.example/abc' : opts.endpoint;
    const sub = endpoint
      ? { endpoint, toJSON: () => ({ endpoint, keys: {} }), unsubscribe: async () => true }
      : null;
    const reg = {
      pushManager: { getSubscription: async () => sub, subscribe: async () => sub },
    };
    const api = vi.fn<(path: string) => Promise<unknown>>(async (path: string) => {
      if (path === '/api/push/heartbeat') {
        if (opts.present instanceof Error) throw opts.present;
        return { ok: true, present: opts.present ?? true };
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
    const mod = await import('./usePush.js');
    return { ...mod, api };
  }

  // registerSW starts the heartbeat without waiting on it.
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('is not known before the server has answered', async () => {
    const { pushReachesThisBrowser } = await load();
    expect(pushReachesThisBrowser()).toBeNull();
  });

  it('is true once the server says it holds this subscription', async () => {
    const { pushReachesThisBrowser, registerSW } = await load({ present: true });
    await registerSW();
    await settle();
    expect(pushReachesThisBrowser()).toBe(true);
  });

  it('is false when the server does not hold it', async () => {
    const { pushReachesThisBrowser, registerSW } = await load({ present: false });
    await registerSW();
    await settle();
    expect(pushReachesThisBrowser()).toBe(false);
  });

  it('is false when the browser has no subscription, without asking the server', async () => {
    const { pushReachesThisBrowser, registerSW, api } = await load({ endpoint: null });
    await registerSW();
    await settle();
    expect(pushReachesThisBrowser()).toBe(false);
    expect(api).not.toHaveBeenCalled();
  });

  it('stays unknown when the request fails', async () => {
    const { pushReachesThisBrowser, registerSW } = await load({ present: new Error('offline') });
    await registerSW();
    await settle();
    expect(pushReachesThisBrowser()).toBeNull();
  });

  it('is false without the notification permission, whatever the server holds', async () => {
    const { pushReachesThisBrowser, registerSW } = await load({ permission: 'denied' });
    await registerSW();
    await settle();
    expect(pushReachesThisBrowser()).toBe(false);
  });

  it('is false where push is not supported', async () => {
    const { pushReachesThisBrowser } = await load({ supported: false });
    expect(pushReachesThisBrowser()).toBe(false);
  });

  it('follows enable and disable', async () => {
    const { pushReachesThisBrowser, registerSW, enable, disable } = await load({ present: false });
    await registerSW();
    await settle();
    await enable();
    expect(pushReachesThisBrowser()).toBe(true);
    await disable();
    expect(pushReachesThisBrowser()).toBe(false);
  });

  it('asks again for the next session', async () => {
    const { pushReachesThisBrowser, registerSW, resetPushState, api } = await load();
    await registerSW();
    await settle();
    resetPushState();
    expect(pushReachesThisBrowser()).toBeNull();
    api.mockClear();
    await registerSW();
    await settle();
    expect(api).toHaveBeenCalledWith('/api/push/heartbeat', expect.anything());
    expect(pushReachesThisBrowser()).toBe(true);
  });
});
