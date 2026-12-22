// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The composer's own ways into an upload (paste, drop) for an account held
// from uploading: each opens the limits modal instead of swallowing the file.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useAuthStore } from '../stores/auth.js';
import { useSettingsStore } from '../stores/settings.js';
import { useUploadsStore } from '../stores/uploads.js';
import { useToastsStore } from '../stores/toasts.js';
import { useAccountLimits } from '../composables/useAccountLimits.js';
import { api } from '../api.js';
vi.mock('../api.js', async (original) => ({
  ...(await original<typeof import('../api.js')>()),
  api: vi.fn<() => Promise<unknown>>(async () => ({ uploaders: [], selectedId: null })),
}));
import MessageInput from './MessageInput.vue';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => void>(),
  socketSendWithAck: vi.fn<() => Promise<{ ok: boolean }>>(() => Promise.resolve({ ok: true })),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

const KEY = '1::#chan';
let mounted: VueWrapper[] = [];
const flush = () => new Promise((r) => setTimeout(r, 0));

function seed(uploads: boolean) {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet', host: 'irc.lurker.chat' }] as never;
  networks.states = { 1: { nick: 'me', state: 'connected' } } as never;
  buffers.buffers[KEY] = { networkId: 1, target: '#chan', members: [], messages: [] } as never;
  networks.activeKey = KEY;
  useRecentBuffersStore().keys = [KEY];
  const auth = useAuthStore();
  auth.user = { id: 1, username: 'held', role: 'user' } as NonNullable<typeof auth.user>;
  auth.setRestrictions({ networks: ['irc.lurker.chat'], uploads });
}

async function composer(): Promise<VueWrapper> {
  const wrapper = mount(MessageInput, { attachTo: document.body });
  mounted.push(wrapper);
  await flush();
  return wrapper;
}

const png = () => new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });

function pasteEvent(file: File): ClipboardEvent {
  const e = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(e, 'clipboardData', {
    value: { items: [{ kind: 'file', getAsFile: () => file }] },
  });
  return e;
}

function dropEvent(file: File): DragEvent {
  const e = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
  Object.defineProperty(e, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
  return e;
}

beforeEach(() => {
  setActivePinia(createPinia());
  useAccountLimits().close();
});
afterEach(() => {
  for (const w of mounted) w.unmount();
  mounted = [];
});

describe('a composer held from uploading', () => {
  it('answers a pasted image with the limits modal, not an upload', async () => {
    seed(false);
    const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
    const wrapper = await composer();
    wrapper.find('textarea').element.dispatchEvent(pasteEvent(png()));
    await flush();
    expect(useAccountLimits().isOpen.value).toBe(true);
    expect(upload).not.toHaveBeenCalled();
  });

  it('answers a dropped file the same way', async () => {
    seed(false);
    const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
    const wrapper = await composer();
    wrapper.find('textarea').element.dispatchEvent(dropEvent(png()));
    await flush();
    expect(useAccountLimits().isOpen.value).toBe(true);
    expect(upload).not.toHaveBeenCalled();
  });

  it('uploads as before when the account may', async () => {
    seed(true);
    const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
    const wrapper = await composer();
    wrapper.find('textarea').element.dispatchEvent(pasteEvent(png()));
    await flush();
    expect(useAccountLimits().isOpen.value).toBe(false);
    expect(upload).toHaveBeenCalledTimes(1);
  });
});

it('confirms an upload with provider-defined choices and resets one-off domain and expiration on the next paste', async () => {
  seed(true);
  const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
  useSettingsStore().values['uploads.prompt'] = true;
  const wrapper = await composer();
  for (const duration of ['7d', '']) {
    vi.mocked(api).mockResolvedValueOnce({
      selectedId: 4,
      uploaders: [
        {
          id: 4,
          driver: 'fixture',
          editable: true,
          expirationOptions: [
            ['24h', '24 hours'],
            ['7d', '7 days'],
          ],
          linkDomains: ['files.test', 'alt.test'],
          config: { expiration: '24h' },
        },
      ],
    });
    const file = png();
    wrapper.find('textarea').element.dispatchEvent(pasteEvent(file));
    await flush();
    expect(upload).not.toHaveBeenCalled();
    const domain = document.querySelector<HTMLSelectElement>('.link-domain select')!;
    expect(domain.selectedOptions[0].textContent).toContain('files.test');
    const select = document.querySelector<HTMLSelectElement>('.expiry:not(.link-domain) select')!;
    expect(select.selectedOptions[0].textContent).toContain('24 hours');
    expect(Array.from(select.options, (option) => option.value)).toEqual(['', '24h', '7d']);
    if (duration) {
      domain.value = 'alt.test';
      domain.dispatchEvent(new Event('change'));
      select.value = duration;
      select.dispatchEvent(new Event('change'));
      await flush();
    }
    const button = document.activeElement as HTMLButtonElement;
    expect(button.textContent?.trim()).toBe('Upload');
    button.click();
    await flush();
    expect(upload).toHaveBeenCalledWith(file, file.name, {
      uploaderId: 4,
      expiration: duration || undefined,
      linkDomain: duration ? 'alt.test' : undefined,
    });
    upload.mockClear();
  }
});

describe('saved upload defaults', () => {
  it('uses the saved defaults without fetching options for paste, drop and file selection', async () => {
    seed(true);
    expect(useSettingsStore().effective('uploads.prompt')).toBe(false);
    const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
    const wrapper = await composer();
    const el = wrapper.get('textarea').element;
    vi.mocked(api).mockClear();
    const file = png();
    el.dispatchEvent(pasteEvent(file));
    el.dispatchEvent(dropEvent(file));
    const input = wrapper.get('input[type="file"]');
    Object.defineProperty(input.element, 'files', { value: [file] });
    await input.trigger('change');
    await flush();
    expect(api).not.toHaveBeenCalled();
    expect(upload.mock.calls).toEqual([[file], [file], [file]]);
    expect(document.querySelector('.expiry')).toBeNull();
  });

  it('still asks before uploading a long draft as text', async () => {
    seed(true);
    const upload = vi.spyOn(useUploadsStore(), 'uploadText').mockResolvedValue(undefined as never);
    const wrapper = await composer();
    const input = wrapper.get('textarea');
    const draft = 'first\nsecond\nthird';
    await input.setValue(draft);
    vi.mocked(api).mockClear();
    await input.trigger('keydown', { key: 'Enter' });
    await flush();
    expect(api).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(document.querySelector('.expiry')).toBeNull();
    const button = document.activeElement as HTMLButtonElement;
    expect(button.textContent?.trim()).toBe('Upload as .txt');
    button.click();
    await flush();
    expect(upload).toHaveBeenCalledExactlyOnceWith(draft, 'message.txt', {});
  });
});

describe('upload confirmation', () => {
  beforeEach(() => {
    useSettingsStore().values['uploads.prompt'] = true;
  });

  const uploader = {
    selectedId: 7,
    uploaders: [{ id: 7, label: 'Photos', editable: true, expirationOptions: [['1h', '1 hour']] }],
  };

  it.each([
    ['', 'Uploader default'],
    ['45m', 'Default (45m)'],
  ])('shows %s for a picked file and cancels without uploading', async (expiration, label) => {
    seed(true);
    const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
    const wrapper = await composer();
    vi.mocked(api).mockResolvedValueOnce({
      ...uploader,
      uploaders: [{ ...uploader.uploaders[0], config: { expiration } }],
    });
    const draft = wrapper.get('textarea');
    await draft.setValue('unsent message');
    const input = wrapper.get('input[type="file"]');
    Object.defineProperty(input.element, 'files', { value: [png()] });
    await input.trigger('change');
    await flush();
    expect(document.body.textContent).toContain('Upload to Photos');
    expect(document.querySelector('.expiry option')?.textContent?.trim()).toBe(label);
    await draft.trigger('keydown', { key: 'Enter' });
    document.querySelector<HTMLButtonElement>('.modal-footer .btn-secondary')!.click();
    await flush();
    expect(draft.element.value).toBe('unsent message');
    expect(document.querySelector('.expiry')).toBeNull();
    expect(upload).not.toHaveBeenCalled();
  });

  it('ignores a second drop during lookup and discards the result after a buffer switch', async () => {
    seed(true);
    const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
    const wrapper = await composer();
    const el = wrapper.get('textarea').element;
    vi.mocked(api).mockClear().mockResolvedValueOnce(uploader);
    el.dispatchEvent(dropEvent(png()));
    el.dispatchEvent(dropEvent(png()));
    useNetworksStore().activeKey = null;
    await flush();
    expect(api).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.expiry')).toBeNull();
    expect(upload).not.toHaveBeenCalled();
  });

  it('reports a failed drop lookup and lets the user retry', async () => {
    seed(true);
    const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
    const wrapper = await composer();
    const el = wrapper.get('textarea').element;
    vi.mocked(api).mockRejectedValueOnce(new Error('offline'));
    el.dispatchEvent(dropEvent(png()));
    await flush();
    expect(useToastsStore().items.at(-1)?.title).toBe('Could not check upload settings');
    expect(upload).not.toHaveBeenCalled();
    const file = png();
    el.dispatchEvent(dropEvent(file));
    await flush();
    expect(upload).toHaveBeenCalledWith(file);
  });

  it('reopens confirmation after a failed lookup and uploads a long draft once', async () => {
    seed(true);
    const uploadText = vi
      .spyOn(useUploadsStore(), 'uploadText')
      .mockResolvedValue(undefined as never);
    const wrapper = await composer();
    const input = wrapper.get('textarea');
    const draft = 'first\nsecond\nthird';
    await input.setValue(draft);
    vi.mocked(api).mockRejectedValueOnce(new Error('offline'));
    await input.trigger('keydown', { key: 'Enter' });
    await flush();
    expect(useToastsStore().items.at(-1)?.title).toBe('Could not check upload settings');
    expect(input.element.value).toBe(draft);
    vi.mocked(api).mockResolvedValueOnce(uploader);
    await input.trigger('keydown', { key: 'Enter' });
    await flush();
    const select = document.querySelector<HTMLSelectElement>('.expiry select')!;
    select.value = '1h';
    select.dispatchEvent(new Event('change'));
    await flush();
    const button = document.activeElement as HTMLButtonElement;
    expect(button.textContent?.trim()).toBe('Upload as .txt');
    button.click();
    await flush();
    expect(uploadText).toHaveBeenCalledExactlyOnceWith(draft, 'message.txt', {
      uploaderId: 7,
      expiration: '1h',
    });
    expect(document.querySelector('.expiry')).toBeNull();
  });
});
