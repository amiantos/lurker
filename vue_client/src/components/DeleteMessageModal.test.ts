// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The menu's Delete confirm (#1591): the redact goes out only from here, with
// the reason when one was typed and can travel.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

import { socketSend } from '../composables/useSocket.js';
import DeleteMessageModal from './DeleteMessageModal.vue';
import { useRedactionsStore } from '../stores/redactions.js';
import { useE2eChannelsStore } from '../stores/e2eChannels.js';

const NET = 1;
let wrapper: VueWrapper | null = null;

function open() {
  useRedactionsStore().openPrompt({
    id: 42,
    networkId: NET,
    target: '#chan',
    nick: 'me',
    text: 'oops',
  });
  wrapper = mount(DeleteMessageModal, { attachTo: document.body });
  return wrapper;
}

async function typeReason(w: VueWrapper, text: string) {
  const input = w.find('input');
  (input.element as HTMLInputElement).value = text;
  await input.trigger('input');
}

describe('DeleteMessageModal', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('shows whose line it is about to delete, without formatting codes', () => {
    useRedactionsStore().openPrompt({
      id: 42,
      networkId: NET,
      target: '#chan',
      nick: 'bob',
      text: '\x0304oops\x03',
    });
    wrapper = mount(DeleteMessageModal, { attachTo: document.body });

    expect(wrapper.find('.quote').text()).toBe('<bob> oops');
  });

  it('stays open, reason and all, when the socket is down', async () => {
    vi.mocked(socketSend).mockReturnValueOnce(false);
    const w = open();
    await typeReason(w, 'wrong channel');
    await w.find('form').trigger('submit');

    expect(useRedactionsStore().prompt.open).toBe(true);
    expect(w.find('[role="alert"]').exists()).toBe(true);
    expect((w.find('input').element as HTMLInputElement).value).toBe('wrong channel');
  });

  it('closes the prompt when its view goes away', () => {
    open().unmount();
    wrapper = null;

    expect(useRedactionsStore().prompt.open).toBe(false);
  });

  it('sends the redact with no reason when none was typed', async () => {
    const w = open();
    await w.find('form').trigger('submit');

    expect(socketSend).toHaveBeenCalledWith({ type: 'redact', messageId: 42 });
    expect(useRedactionsStore().prompt.open).toBe(false);
  });

  it('sends the reason that was typed, trimmed', async () => {
    const w = open();
    await typeReason(w, '  wrong channel ');
    await w.find('form').trigger('submit');

    expect(socketSend).toHaveBeenCalledWith({
      type: 'redact',
      messageId: 42,
      reason: 'wrong channel',
    });
  });

  it('sends nothing on Cancel', async () => {
    const w = open();
    await typeReason(w, 'never mind');
    await w.find('.btn-secondary').trigger('click');

    expect(socketSend).not.toHaveBeenCalled();
    expect(useRedactionsStore().prompt.open).toBe(false);
  });

  it('has no reason field on an end-to-end encrypted channel', async () => {
    // A reason would be cleartext there; the server drops it anyway.
    useE2eChannelsStore().byNetwork = { [NET]: ['#chan'] };
    const w = open();

    expect(w.find('input').exists()).toBe(false);
    await w.find('form').trigger('submit');
    expect(socketSend).toHaveBeenCalledWith({ type: 'redact', messageId: 42 });
  });

  it("does not delete on the Enter that confirms an IME's candidate", async () => {
    const w = open();
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      cancelable: true,
      bubbles: true,
    });
    w.find('input').element.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
  });
});
