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
import { useUploadsStore } from '../stores/uploads.js';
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

it('confirms an upload with provider-defined choices and resets one-off expiration on the next paste', async () => {
  seed(true);
  const upload = vi.spyOn(useUploadsStore(), 'upload').mockResolvedValue(undefined as never);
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
          config: { expiration: '24h' },
        },
      ],
    });
    const file = png();
    wrapper.find('textarea').element.dispatchEvent(pasteEvent(file));
    await flush();
    expect(upload).not.toHaveBeenCalled();
    const select = document.querySelector<HTMLSelectElement>('.expiry select')!;
    expect(select.selectedOptions[0].textContent).toContain('24 hours');
    expect(Array.from(select.options, (option) => option.value)).toEqual(['', '24h', '7d']);
    if (duration) {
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
    });
    upload.mockClear();
  }
});
