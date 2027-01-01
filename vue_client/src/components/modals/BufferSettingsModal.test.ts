// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The settings one buffer or one network can have of its own (#1768).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { api } from '../../api.js';
import BufferSettingsModal from './BufferSettingsModal.vue';
import { useBuffersStore } from '../../stores/buffers.js';
import { useConfigStore } from '../../stores/config.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useNickMetadataStore } from '../../stores/nickMetadata.js';

vi.mock('../../api.js', () => ({
  api: vi.fn<(path: string, opts?: unknown) => Promise<unknown>>(),
}));

const NET = 1;
const BUF = 10;
let wrapper: VueWrapper | null = null;

function seed() {
  setActivePinia(createPinia());
  useConfigStore().features = { linkPreviews: true, bouncer: false, dcc: false, markup: false };
  const networks = useNetworksStore();
  networks.networks = [{ id: NET, name: 'libera' }] as unknown as typeof networks.networks;
  const buffers = useBuffersStore();
  buffers.buffers = {
    [String(BUF)]: { key: String(BUF), id: BUF, networkId: NET, target: '#lurker', messages: [] },
  } as unknown as typeof buffers.buffers;
  const settings = useSettingsStore();
  settings.loaded = true;
  return settings;
}

function open(initialTab: 'buffer' | 'network' = 'buffer') {
  wrapper = mount(BufferSettingsModal, {
    props: { networkId: NET, bufferId: BUF, initialTab },
    attachTo: document.body,
  });
  return wrapper;
}

const keys = (w: VueWrapper) => w.findAll('select').map((s) => s.attributes('aria-label'));
const select = (w: VueWrapper, label: string) =>
  w.findAll('select').find((s) => s.attributes('aria-label') === label)!;

describe('BufferSettingsModal', () => {
  beforeEach(() => vi.mocked(api).mockReset());
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('lists what a buffer can set, and on the network tab the network-only keys too', async () => {
    seed();
    const w = open();
    expect(keys(w)).toContain('Send typing notifications');
    expect(keys(w)).not.toContain('Where notices to you appear');
    const tabs = w.findAll('[role="tab"]');
    expect(tabs.map((t) => t.text())).toEqual(['#lurker', 'libera']);
    await tabs[1].trigger('click');
    expect(keys(w)).toContain('Where notices to you appear');
  });

  it('a row left alone shows what it inherits: the network’s value, else the user’s', () => {
    const settings = seed();
    settings.values = { 'chat.events': 'smart' };
    settings.scoped = {
      networks: { [NET]: { 'chat.send_typing_notifications': false } },
      buffers: {},
    };
    const w = open();
    const typing = select(w, 'Send typing notifications');
    expect((typing.element as HTMLSelectElement).value).toBe('');
    expect(typing.find('option').text()).toBe('Default (Off)');
  });

  it('a pick writes the value for the buffer, and Default clears it', async () => {
    const settings = seed();
    vi.mocked(api).mockResolvedValue({
      scoped: { networks: {}, buffers: { [BUF]: { 'chat.send_typing_notifications': false } } },
    });
    const w = open();
    await select(w, 'Send typing notifications').setValue('false');
    await flushPromises();
    expect(vi.mocked(api)).toHaveBeenLastCalledWith('/api/settings/scoped', {
      method: 'PATCH',
      body: { bufferId: BUF, changes: { 'chat.send_typing_notifications': false }, resets: [] },
    });
    expect(settings.effectiveFor('chat.send_typing_notifications', { bufferId: BUF })).toBe(false);
    expect((select(w, 'Send typing notifications').element as HTMLSelectElement).value).toBe(
      'false',
    );

    vi.mocked(api).mockResolvedValue({ scoped: { networks: {}, buffers: {} } });
    await select(w, 'Send typing notifications').setValue('');
    await flushPromises();
    expect(vi.mocked(api)).toHaveBeenLastCalledWith('/api/settings/scoped', {
      method: 'PATCH',
      body: { bufferId: BUF, changes: {}, resets: ['chat.send_typing_notifications'] },
    });
  });

  it('the network tab writes for the network', async () => {
    seed();
    vi.mocked(api).mockResolvedValue({ scoped: { networks: {}, buffers: {} } });
    const w = open('network');
    await select(w, 'Where notices to you appear').setValue('server');
    await flushPromises();
    expect(vi.mocked(api)).toHaveBeenLastCalledWith('/api/settings/scoped', {
      method: 'PATCH',
      body: { networkId: NET, changes: { 'chat.notice_buffer': 'server' }, resets: [] },
    });
  });

  it('shows a refusal', async () => {
    seed();
    // Only the write: a store reads through the same mock as it is made.
    vi.mocked(api).mockImplementation((path) =>
      path === '/api/settings/scoped'
        ? Promise.reject(new Error('unknown buffer'))
        : Promise.resolve({}),
    );
    const w = open();
    await select(w, 'Send typing notifications').setValue('false');
    await flushPromises();
    expect(w.find('.error').text()).toBe('unknown buffer');
  });

  // #1698: the name the buffer is shown under, the record `/name` writes.
  describe('the Name row', () => {
    const input = (w: VueWrapper) => w.find('#buffer-settings-name');
    // The store's own sends are covered in its test; here, what it is asked.
    function spy() {
      const store = useNickMetadataStore();
      return {
        set: vi.spyOn(store, 'set').mockImplementation(() => true),
        reset: vi.spyOn(store, 'reset').mockImplementation(() => true),
      };
    }

    it('names the channel on Enter, and follows the server’s echo', async () => {
      seed();
      const { set } = spy();
      const w = open();
      await input(w).setValue('  Side room ');
      await input(w).trigger('keydown', { key: 'Enter' });
      expect(set.mock.calls).toEqual([[NET, '#lurker', 'display-name', 'Side room']]);
      expect(w.find('.name-field button').exists()).toBe(false);
      useNickMetadataStore().applyUpdate(NET, '#lurker', { 'display-name': 'Elsewhere' });
      await flushPromises();
      expect((input(w).element as HTMLInputElement).value).toBe('Elsewhere');
      expect(w.find('.name-field button').exists()).toBe(true);
    });

    it('an emptied field, or Reset, goes back to the real name', async () => {
      seed();
      useNickMetadataStore().applyUpdate(NET, '#lurker', { 'display-name': 'Side room' });
      const { set, reset } = spy();
      const w = open();
      expect((input(w).element as HTMLInputElement).value).toBe('Side room');
      const asked = [NET, '#lurker', 'display-name'];
      await input(w).setValue('');
      await input(w).trigger('blur');
      expect(reset.mock.calls).toEqual([asked]);
      await input(w).setValue('Side room');
      await w.find('.name-field button').trigger('click');
      expect(reset.mock.calls).toEqual([asked, asked]);
      expect(set).not.toHaveBeenCalled();
    });

    // The Enter that confirms an IME candidate is not a save, and an echo
    // never replaces what is being typed.
    it('leaves a composition and a half-typed name alone', async () => {
      seed();
      const { set } = spy();
      const w = open();
      await input(w).setValue('Side');
      await input(w).trigger('keydown', { key: 'Enter', isComposing: true });
      await input(w).trigger('keydown', { key: 'Enter', keyCode: 229 });
      expect(set).not.toHaveBeenCalled();
      useNickMetadataStore().applyUpdate(NET, '#lurker', { 'display-name': 'Elsewhere' });
      await flushPromises();
      expect((input(w).element as HTMLInputElement).value).toBe('Side');
    });

    it('says so when the save could not go out, and keeps the text', async () => {
      seed();
      const { set } = spy();
      set.mockImplementation(() => false);
      const w = open();
      await input(w).setValue('Side room');
      await input(w).trigger('blur');
      expect(w.find('.row .error').text()).toBe('Not connected to the server. Nothing saved.');
      expect((input(w).element as HTMLInputElement).value).toBe('Side room');
      set.mockImplementation(() => true);
      await input(w).trigger('blur');
      expect(set).toHaveBeenCalledTimes(2);
      expect(w.find('.row .error').exists()).toBe(false);
    });

    // Cleared before the save's echo is back: the store holds no name yet.
    it('a name cleared while its save is on the way is still reset', async () => {
      seed();
      const { set, reset } = spy();
      const w = open();
      await input(w).setValue('Side room');
      await input(w).trigger('keydown', { key: 'Enter' });
      await input(w).setValue('');
      await input(w).trigger('blur');
      expect(set).toHaveBeenCalledTimes(1);
      expect(reset.mock.calls).toEqual([[NET, '#lurker', 'display-name']]);
    });

    it('says why a name is refused, and sends nothing', async () => {
      seed();
      const { set, reset } = spy();
      const w = open();
      await input(w).setValue('\x02\x0f');
      await input(w).trigger('blur');
      expect(set).not.toHaveBeenCalled();
      expect(reset).not.toHaveBeenCalled();
      expect(w.find('.row .error').text()).toBe('That name would print nothing.');
    });

    it('is not offered on the network tab, a server buffer, or a buffer with yourself', async () => {
      seed();
      const w = open('network');
      expect(input(w).exists()).toBe(false);
      w.unmount();

      for (const target of [':server:1', 'me']) {
        seed();
        const networks = useNetworksStore();
        networks.states = { [NET]: { state: 'connected', nick: 'Me' } } as never;
        useBuffersStore().buffers[String(BUF)]!.target = target;
        const again = open();
        expect(input(again).exists()).toBe(false);
        again.unmount();
      }
      wrapper = null;
    });
  });
});
