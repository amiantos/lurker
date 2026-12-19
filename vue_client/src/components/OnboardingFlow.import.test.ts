// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import OnboardingFlow from './OnboardingFlow.vue';
import ArchiveImport from './ArchiveImport.vue';
import { useNetworksStore } from '../stores/networks.js';
import { useSettingsStore } from '../stores/settings.js';
import { resetOnboarding, useOnboarding } from '../composables/useOnboarding.js';

const { api, apiMultipart, resetSession, uploadInChunks } = vi.hoisted(() => ({
  api: vi.fn<() => Promise<unknown>>(),
  apiMultipart: vi.fn<(url: string) => Promise<unknown>>(),
  resetSession: vi.fn<() => void>(),
  uploadInChunks: vi.fn<(file: File) => Promise<unknown>>(),
}));
vi.mock('../api.js', async (original) => ({
  ...(await original<typeof import('../api.js')>()),
  api,
  apiMultipart,
}));
vi.mock('../lib/chunkedUpload.js', () => ({ uploadInChunks }));
vi.mock('../composables/useSessionReset.js', () => ({ resetSession }));
vi.mock('vue-router', () => ({ useRouter: () => ({ replace: () => {} }) }));

let wrapper: VueWrapper;

// Past the look question, where the first thing shown is the two ways in.
function mountFlow(solePick = false) {
  useSettingsStore().values = { 'onboarding.look_answered': true } as never;
  useOnboarding().isOpen.value = true;
  const sole = { name: 'Home', host: 'irc.home.example', port: 6697, tls: true, tags: [] };
  wrapper = mount(OnboardingFlow, {
    global: {
      stubs: {
        NetworkPicker: {
          template: '<div class="network-picker-stub" />',
          mounted(this: { $emit: (...args: unknown[]) => void }) {
            if (solePick) this.$emit('select', sole, true);
          },
        },
      },
    },
  });
}

const link = () => wrapper.find('[data-start="import"]');
const connect = () => wrapper.find('[data-start="connect"]');
const importer = () => wrapper.findComponent(ArchiveImport);

async function chooseFile(size = 10) {
  const input = wrapper.find('input[type="file"]');
  const file = new File(['x'.repeat(size)], 'alice.lurk');
  Object.defineProperty(input.element, 'files', { value: [file] });
  await input.trigger('change');
}

describe('OnboardingFlow — importing', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetOnboarding();
    vi.clearAllMocks();
    api.mockResolvedValue({ maxImportBytes: 100 });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
  });
  afterEach(() => {
    wrapper.unmount();
    vi.useRealTimers();
  });

  it('offers both ways in, and each comes back to the choice', async () => {
    mountFlow();
    expect(wrapper.find('h2').text()).toBe('getting started');
    await link().trigger('click');
    expect(importer().exists()).toBe(true);
    await wrapper.find('.back-link').trigger('click');
    await connect().trigger('click');
    expect(wrapper.find('.network-picker-stub').exists()).toBe(true);
    await wrapper.find('.sub-link').trigger('click');
    expect(link().exists()).toBe(true);
  });

  it('comes back to the choice from the only network, where the picker has nothing else', async () => {
    mountFlow(true);
    await connect().trigger('click');
    await flushPromises();
    expect(wrapper.find('h2').text()).toBe('connect to Home');
    await wrapper.find('.back-link').trigger('click');
    expect(link().exists()).toBe(true);
  });

  it('sends the file, and stays open until it is answered', async () => {
    let answer!: (body: unknown) => void;
    apiMultipart.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    mountFlow();
    await link().trigger('click');
    await chooseFile();
    await importer().find('.btn-primary').trigger('click');
    expect(apiMultipart.mock.calls[0]![0]).toBe('/api/imports');

    await wrapper.find('.close-btn').trigger('click');
    expect(useOnboarding().isOpen.value).toBe(true);
    expect(wrapper.find('.skip').attributes('disabled')).toBeDefined();
    expect(wrapper.find('.back-link').attributes('disabled')).toBeDefined();

    answer({ counts: { networks: 2, messages: 1234 } });
    await flushPromises();
    expect(importer().text()).toContain('Imported 2 network(s), 1,234 message(s)');
    // Resetting closes the flow, so not while the notice is up.
    expect(resetSession).not.toHaveBeenCalled();
    expect(importer().find('.btn-primary').exists()).toBe(false);
    vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    vi.advanceTimersByTime(800);
    expect(resetSession).toHaveBeenCalledOnce();
  });

  it('asks for the limits again before sending, and sends in chunks', async () => {
    api.mockRejectedValueOnce(new Error('offline'));
    api.mockResolvedValue({ uploadChunkBytes: 1000 });
    uploadInChunks.mockRejectedValue(new Error('stop here'));
    mountFlow();
    await link().trigger('click');
    await flushPromises();
    await chooseFile();
    await importer().find('.btn-primary').trigger('click');
    await flushPromises();
    expect(uploadInChunks).toHaveBeenCalledOnce();
    expect(apiMultipart).not.toHaveBeenCalled();
  });

  it('cannot be reached while a connect is on its way', async () => {
    useNetworksStore().create = (() => new Promise(() => {})) as never;
    mountFlow(true);
    await connect().trigger('click');
    await flushPromises();
    await wrapper.find('form').trigger('submit');
    expect(wrapper.find('.back-link').attributes('disabled')).toBeDefined();
  });

  it('says why an import failed, and can be closed again', async () => {
    apiMultipart.mockRejectedValue(new Error('file is not a valid zip archive'));
    mountFlow();
    await link().trigger('click');
    await chooseFile();
    await importer().find('.btn-primary').trigger('click');
    await flushPromises();
    expect(importer().text()).toContain('file is not a valid zip archive');
    expect(resetSession).not.toHaveBeenCalled();
    await wrapper.find('.close-btn').trigger('click');
    expect(useOnboarding().isOpen.value).toBe(false);
  });

  it('refuses a file over the limit before sending it', async () => {
    mountFlow();
    await link().trigger('click');
    await chooseFile(101);
    await flushPromises();
    expect(importer().text()).toContain('can only accept 100 B');
    expect(importer().find('.btn-primary').attributes('disabled')).toBeDefined();
  });

  it('asks for the tick first where the pane wants one', async () => {
    mountFlow();
    wrapper.unmount();
    wrapper = mount(ArchiveImport, { props: { limits: null, confirm: true } });
    await chooseFile();
    const button = wrapper.find('.btn-primary');
    expect(button.attributes('disabled')).toBeDefined();
    await wrapper.find('input[type="checkbox"]').setValue(true);
    expect(button.attributes('disabled')).toBeUndefined();
  });
});
