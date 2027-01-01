// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// A watcher created in `useSocket`'s `onMounted` joins the calling component's effect scope and
// stops when it unmounts (#693). Each test unmounts the owning component before flipping the
// toggle; with it still mounted the assertion passes against the bug.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

// `vi.hoisted`: the `vi.mock` factory is hoisted above ordinary top-level consts.
const { primePreviews } = vi.hoisted(() => ({
  primePreviews: vi.fn<(texts: unknown[], toggles: unknown) => void>(),
}));
vi.mock('./useLinkPreview.js', () => ({
  primePreviews,
  // The mock replaces the whole module, so any other export its importers read must exist.
  previewRevision: { value: 0 },
}));

// `open()` runs in the same onMounted; a fake keeps it from reaching the network.
class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  close(): void {}
  send(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

import { useSocket, resetPreviewToggleWiring } from './useSocket.js';
import { useConfigStore } from '../stores/config.js';
import { useSettingsStore } from '../stores/settings.js';
import { useBuffersStore } from '../stores/buffers.js';

const RouteView = defineComponent({
  setup() {
    useSocket();
    return () => null;
  },
});

function seed({ inlineMedia = false, linkPreviews = false } = {}) {
  setActivePinia(createPinia());
  useConfigStore().features = { linkPreviews: true, bouncer: false, dcc: false, markup: false };
  const settings = useSettingsStore();
  settings.values = {
    'chat.inline_media.enabled': inlineMedia,
    'chat.link_previews.enabled': linkPreviews,
  };
  settings.loaded = true;
  // One loaded buffer with a message, so a re-prime has something to prime.
  const buffers = useBuffersStore();
  buffers.buffers = {
    'n1:#chan': {
      networkId: 1,
      target: '#chan',
      messages: [{ id: 1, type: 'message', text: 'see https://e.test/x', target: '#chan' }],
    },
  } as unknown as typeof buffers.buffers;
  return settings;
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  primePreviews.mockClear();
  resetPreviewToggleWiring();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetPreviewToggleWiring();
});

describe('preview toggle re-prime survives a route change (#693)', () => {
  it('still fires after the component that wired it has unmounted', async () => {
    const settings = seed();

    const chat = mount(RouteView);
    await nextTick();

    // The app has no KeepAlive, so a route change is a real teardown, not a deactivation.
    chat.unmount();
    await nextTick();
    primePreviews.mockClear();

    settings.values = { ...settings.values, 'chat.link_previews.enabled': true };
    await nextTick();

    expect(primePreviews).toHaveBeenCalled();
  });

  it('fires for a second route that calls useSocket() after the first is gone', async () => {
    const settings = seed();

    const chat = mount(RouteView);
    await nextTick();
    chat.unmount();
    await nextTick();

    // The second caller hits the module-level wired-once latch.
    const settingsView = mount(RouteView);
    await nextTick();
    primePreviews.mockClear();

    settings.values = { ...settings.values, 'chat.inline_media.enabled': true };
    await nextTick();

    expect(primePreviews).toHaveBeenCalled();
    settingsView.unmount();
  });

  it('primes every loaded buffer, not just the one on screen', async () => {
    const settings = seed();
    const buffers = useBuffersStore();
    buffers.buffers = {
      'n1:#a': {
        networkId: 1,
        target: '#a',
        messages: [{ id: 1, type: 'message', text: 'https://e.test/a', target: '#a' }],
      },
      'n1:#b': {
        networkId: 1,
        target: '#b',
        messages: [{ id: 2, type: 'message', text: 'https://e.test/b', target: '#b' }],
      },
    } as unknown as typeof buffers.buffers;

    const chat = mount(RouteView);
    await nextTick();
    chat.unmount();
    await nextTick();
    primePreviews.mockClear();

    settings.values = { ...settings.values, 'chat.link_previews.enabled': true };
    await nextTick();

    expect(primePreviews).toHaveBeenCalledTimes(2);
  });

  it('does not re-prime when a setting is switched OFF', async () => {
    const settings = seed({ linkPreviews: true });

    const chat = mount(RouteView);
    await nextTick();
    chat.unmount();
    await nextTick();
    primePreviews.mockClear();

    settings.values = { ...settings.values, 'chat.link_previews.enabled': false };
    await nextTick();

    expect(primePreviews).not.toHaveBeenCalled();
  });

  // #1768: the settings are read per buffer, so one switched on for a buffer
  // or its network primes those buffers and no others.
  function twoBuffers() {
    const buffers = useBuffersStore();
    buffers.buffers = {
      '10': {
        key: '10',
        id: 10,
        networkId: 1,
        target: '#a',
        messages: [{ id: 1, type: 'message', text: 'https://e.test/a', target: '#a' }],
      },
      '20': {
        key: '20',
        id: 20,
        networkId: 2,
        target: '#b',
        messages: [{ id: 2, type: 'message', text: 'https://e.test/b', target: '#b' }],
      },
    } as unknown as typeof buffers.buffers;
  }

  async function wired() {
    const chat = mount(RouteView);
    await nextTick();
    chat.unmount();
    await nextTick();
    primePreviews.mockClear();
  }

  it('primes only the buffer a setting was switched on for', async () => {
    const settings = seed();
    twoBuffers();
    await wired();

    settings.applyScopedRemote({ bufferId: 10, changes: { 'chat.link_previews.enabled': true } });
    await nextTick();

    expect(primePreviews.mock.calls.map(([texts]) => texts)).toEqual([['https://e.test/a']]);
  });

  it('primes the buffers of a network a setting was switched on for', async () => {
    const settings = seed();
    twoBuffers();
    await wired();

    settings.applyScopedRemote({ networkId: 2, changes: { 'chat.inline_media.enabled': true } });
    await nextTick();

    expect(primePreviews.mock.calls.map(([texts]) => texts)).toEqual([['https://e.test/b']]);
  });

  it('leaves a buffer switched off alone when the setting goes on everywhere', async () => {
    const settings = seed();
    twoBuffers();
    settings.scoped = { networks: {}, buffers: { 10: { 'chat.link_previews.enabled': false } } };
    await wired();

    settings.values = { ...settings.values, 'chat.link_previews.enabled': true };
    await nextTick();

    expect(primePreviews.mock.calls.map(([texts]) => texts)).toEqual([['https://e.test/b']]);
  });
});
