// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Runs against the real router: router.push resolves asynchronously, so
// `route.params` lags a push by a tick. The sibling suite's mocked router is
// synchronous and cannot show that.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, reactive } from 'vue';
import { mount } from '@vue/test-utils';
import { createRouter, createMemoryHistory, RouterView } from 'vue-router';

const s = reactive({
  networks: { activeKey: null as string | null },
  buffers: {} as Record<
    string,
    { key: string; id?: number; networkId: number | null; target: string }
  >,
});

vi.mock('./useSocket.js', () => ({ connected: { value: true } }));
vi.mock('../stores/networks.js', () => ({ useNetworksStore: () => s.networks }));
vi.mock('../stores/toasts.js', () => ({ useToastsStore: () => ({ push: () => {} }) }));
vi.mock('../stores/buffers.js', () => ({
  useBuffersStore: () => ({
    byKey: (k: string) => s.buffers[k] ?? null,
    byId: (id: number) => Object.values(s.buffers).find((b) => b.id === id) ?? null,
    activate: (networkId: number | null, target: string) => {
      s.networks.activeKey = networkId == null ? target : `${networkId}::${target}`;
    },
    leaveActive: () => {
      s.networks.activeKey = null;
    },
  }),
  bufferKey: (networkId: number | null, target: string) =>
    networkId == null ? target : `${networkId}::${target}`,
}));

import { useBufferRoute, pushBuffer } from './useBufferRoute.js';

function known(key: string, id: number): void {
  const sep = key.indexOf('::');
  s.buffers[key] = {
    key: key,
    networkId: Number(key.slice(0, sep)),
    target: key.slice(sep + 2),
    id,
  };
}

/** Lets an in-flight navigation land. */
const settle = () => new Promise((r) => setTimeout(r, 0));

const mounted: Array<{ unmount: () => void }> = [];

async function mkApp() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'chat', component: { render: () => null } },
      { path: '/buffer/:id', name: 'buffer', component: { render: () => null } },
      { path: '/buffer/:id/members', name: 'buffer-members', component: { render: () => null } },
    ],
  });
  const app = mount(
    defineComponent({
      setup() {
        useBufferRoute();
        return () => h(RouterView);
      },
    }),
    { global: { plugins: [router] } },
  );
  // Recording starts after the initial `/` navigation, so `navs` excludes it.
  mounted.push(app);
  await router.isReady();
  const navs: string[] = [];
  router.afterEach((to) => navs.push(to.fullPath));
  return { router, app, navs };
}

async function tapBuffer(
  router: Awaited<ReturnType<typeof mkApp>>['router'],
  key: string,
  id: number,
) {
  s.networks.activeKey = key;
  pushBuffer(router, id); // what MobileChat's openActiveBuffer does
  await settle();
}

beforeEach(() => {
  s.networks.activeKey = null;
  s.buffers = {};
});

afterEach(() => {
  // Every mounted useBufferRoute shares the module-level in-flight guard: a
  // leaked one swallows the next test's navigation into a stale router.
  while (mounted.length) mounted.pop()?.unmount();
});

describe('useBufferRoute against the real router', () => {
  it('opens a buffer with exactly ONE navigation', async () => {
    known('1::#a', 7);
    const { router, navs } = await mkApp();

    await tapBuffer(router, '1::#a', 7);

    // Two pushes leave two history entries, so the first swipe back appears to
    // do nothing, and they resolve through a route naming the previous buffer,
    // which highlights the wrong channel in the list.
    expect(navs).toEqual(['/buffer/7']);
  });

  it('leaves the active buffer alone when swiping back to the list', async () => {
    known('1::#a', 7);
    known('1::#b', 8);
    const { router, navs } = await mkApp();

    await tapBuffer(router, '1::#a', 7);
    await router.push('/'); // back arrow to the list
    await settle();
    await tapBuffer(router, '1::#b', 8);
    navs.length = 0;

    router.back();
    await settle();

    expect(router.currentRoute.value.fullPath).toBe('/');
    // #a active here means a stray navigation resolved through /buffer/7: the
    // list flashes the wrong row.
    expect(s.networks.activeKey).toBe('1::#b');
    expect(navs).toEqual(['/']);
  });

  it('walks one screen per gesture: members -> buffer -> list', async () => {
    known('1::#a', 7);
    const { router } = await mkApp();

    await tapBuffer(router, '1::#a', 7);
    await router.push('/buffer/7/members');
    await settle();

    router.back();
    await settle();
    expect(router.currentRoute.value.name).toBe('buffer');

    router.back();
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/');
  });
});

describe('navigating off the members screen', () => {
  it('goes to the buffer even though the members route carries the same id', async () => {
    // `/buffer/7/members` has params.id === '7' too, so a guard comparing only
    // the id does nothing, and a jump to the current buffer (a toast (#444), a
    // search hit) cannot leave the member list.
    known('1::#a', 7);
    const { router } = await mkApp();
    await tapBuffer(router, '1::#a', 7);
    await router.push('/buffer/7/members');
    await settle();

    pushBuffer(router, 7); // what useJumpToMessage's afterActivate does
    await settle();

    expect(router.currentRoute.value.name).toBe('buffer');
    expect(router.currentRoute.value.fullPath).toBe('/buffer/7');
  });
});

describe('a cold-start deep link vs. a later activation', () => {
  it('lets ANY activation take the URL from a pending resolution', async () => {
    // While `/buffer/7` waits on the socket, another activation wins and cancels
    // the wait, so a click mid-resolve is not yanked back. A default activation
    // wins too; the guard against that is at its call site (utils/defaultBuffer).
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'chat', component: { render: () => null } },
        { path: '/buffer/:id', name: 'buffer', component: { render: () => null } },
        { path: '/buffer/:id/members', name: 'buffer-members', component: { render: () => null } },
      ],
    });
    await router.push('/buffer/7');
    const app = mount(
      defineComponent({
        setup() {
          useBufferRoute();
          return () => h(RouterView);
        },
      }),
      { global: { plugins: [router] } },
    );
    mounted.push(app);
    await settle();

    known('2::#other', 3);
    s.networks.activeKey = '2::#other';
    await settle();

    expect(router.currentRoute.value.fullPath).toBe('/buffer/3');

    // Buffer 7 arriving later must not revive the cancelled wait.
    known('1::#a', 7);
    await settle();
    expect(s.networks.activeKey).toBe('2::#other');
  });
});
