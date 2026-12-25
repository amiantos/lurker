// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A deleted line in the timeline (#1013): the placeholder where its words were,
// on a row read back that way and on one deleted while on screen; its reactions
// gone with it; its quote in a reply reading as deleted.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import MessageList from './MessageList.vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useReactionsStore } from '../../stores/reactions.js';
import { useRedactionsStore } from '../../stores/redactions.js';
import { useRelayBotsStore } from '../../stores/relayBots.js';
import { useIgnoresStore } from '../../stores/ignores.js';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let wrapper: VueWrapper | null = null;
let nextId = 1;
const T = '2026-11-05T00:00:00.000Z';

function line(nick: string, text: string, extra: Record<string, unknown> = {}) {
  const id = nextId++;
  return {
    id,
    networkId: 1,
    bufferId: 9,
    target: '#chan',
    type: 'message',
    nick,
    text,
    userhost: `${nick}!~u@host`,
    time: new Date(Date.UTC(2026, 10, 5, 12, id)).toISOString(),
    self: nick === 'me',
    msgid: `m${id}`,
    ...extra,
  };
}

function mountWith(messages: Record<string, unknown>[]) {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
  const b = buffers.ensure(1, '#chan', 9);
  b.messages = messages as never;
  b.lastReadId = 999;
  networks.activeKey = '1::#chan';
  wrapper = mount(MessageList, { attachTo: document.body });
  return wrapper;
}

const rowOf = (w: VueWrapper, id: number) => w.find(`[data-msg-id="${id}"]`);

describe('MessageList — deleted lines', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    nextId = 1;
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('shows the placeholder for a line read back as deleted, naming an op and the reason', () => {
    const gone = line('bob', null as never, { redaction: { by: 'opal', reason: 'spam', time: T } });
    const own = line('bob', null as never, { redaction: { by: 'bob', time: T } });
    const kept = line('carol', 'still here');
    const w = mountWith([gone, own, kept]);
    expect(rowOf(w, gone.id).find('.body .deleted').text()).toBe('message deleted by opal: spam');
    expect(rowOf(w, own.id).find('.body .deleted').text()).toBe('message deleted');
    expect(rowOf(w, kept.id).find('.body .deleted').exists()).toBe(false);
    expect(rowOf(w, kept.id).find('.body').text()).toContain('still here');
  });

  // #1593: the words are kept to one side, and shown to the reader who asks.
  describe('what it said', () => {
    const toggle = (w: VueWrapper, id: number) => rowOf(w, id).find('.body .cons-toggle');
    const words = (w: VueWrapper, id: number) => rowOf(w, id).find('.body .deleted-words');

    it('stays hidden until asked for, and hides again', async () => {
      const gone = line('bob', null as never, {
        redaction: { by: 'bob', time: T, text: 'see https://example.com/x' },
      });
      const w = mountWith([gone]);
      expect(rowOf(w, gone.id).find('.body').text()).not.toContain('example.com');
      expect(toggle(w, gone.id).attributes('aria-expanded')).toBe('false');

      await toggle(w, gone.id).trigger('click');
      expect(words(w, gone.id).text()).toBe('see https://example.com/x');
      expect(toggle(w, gone.id).attributes('aria-expanded')).toBe('true');
      // Still a deleted line: the placeholder stays, and nothing is previewed.
      expect(rowOf(w, gone.id).find('.body .deleted').text()).toBe('message deleted');
      expect(rowOf(w, gone.id).find('.message-body, .preview, .attachments').exists()).toBe(false);

      await toggle(w, gone.id).trigger('click');
      expect(words(w, gone.id).exists()).toBe(false);
    });

    it('offers nothing on a line deleted before the words were kept', () => {
      const gone = line('bob', null as never, { redaction: { by: 'bob', time: T } });
      const w = mountWith([gone]);
      expect(toggle(w, gone.id).exists()).toBe(false);
    });

    it('opens a line deleted while on screen from the words its frame carried', async () => {
      const m = line('bob', 'oops');
      const w = mountWith([m]);
      useRedactionsStore().applyFrame({
        networkId: 1,
        bufferId: 9,
        target: '#chan',
        messageId: m.id,
        by: 'bob',
        self: false,
        time: T,
        text: 'oops',
      });
      await nextTick();
      expect(rowOf(w, m.id).find('.body').text()).not.toContain('oops');

      await toggle(w, m.id).trigger('click');
      expect(words(w, m.id).text()).toBe('oops');
    });

    it('stays open across a remount of the list', async () => {
      // The phone layout takes the list down for every trip to the buffer list.
      const gone = line('bob', null as never, { redaction: { by: 'bob', time: T, text: 'oops' } });
      const w = mountWith([gone]);
      await toggle(w, gone.id).trigger('click');
      w.unmount();
      wrapper = mount(MessageList, { attachTo: document.body });

      expect(words(wrapper, gone.id).text()).toBe('oops');
    });

    it('names who a relay was speaking for, and shows their words without the envelope', async () => {
      useRelayBotsStore().applyUpdate(1, 'bridge', true, '');
      const gone = line('bridge', null as never, {
        redaction: { by: 'bridge', time: T, text: '<dana> from the other side' },
      });
      const w = mountWith([gone]);
      expect(rowOf(w, gone.id).text()).toContain('dana');

      // The bridge sent the line and deleted it: nobody else stepped in.
      expect(rowOf(w, gone.id).find('.body .deleted').text()).toBe('message deleted');

      await toggle(w, gone.id).trigger('click');
      expect(words(w, gone.id).text()).toBe('from the other side');
    });

    it('keeps a line hidden that an ignore rule on its words was hiding', () => {
      // Read back, the row has no text for the rule to match; the kept words do.
      useIgnoresStore().global = [
        {
          id: 1,
          createdAt: '',
          mask: null,
          channels: null,
          pattern: 'spoiler',
          patternKind: 'substr',
          levels: ['ALL'],
          isExcept: false,
          expiresAt: null,
        },
      ] as never;
      const gone = line('bob', null as never, {
        redaction: { by: 'bob', time: T, text: 'big spoiler ahead' },
      });
      const w = mountWith([gone]);

      expect(rowOf(w, gone.id).exists()).toBe(false);
    });
  });

  it('blanks a line deleted while on screen, and takes its reactions down', async () => {
    const m = line('bob', 'oops');
    const w = mountWith([m]);
    useReactionsStore().byMessage.set(m.id, [{ nick: 'carol', value: '👍', self: false }]);
    await nextTick();
    expect(rowOf(w, m.id).find('.body').text()).toContain('oops');
    expect(rowOf(w, m.id).find('.reaction-row, .reactions').exists()).toBe(true);

    useRedactionsStore().applyFrame({
      networkId: 1,
      bufferId: 9,
      target: '#chan',
      messageId: m.id,
      by: 'bob',
      self: false,
      time: T,
    });
    await nextTick();
    const row = rowOf(w, m.id);
    expect(row.find('.body .deleted').text()).toBe('message deleted');
    expect(row.find('.body').text()).not.toContain('oops');
    expect(row.find('.reaction-row, .reactions').exists()).toBe(false);
  });

  it('turns a reply’s quote into "message deleted" when the parent goes while on screen', async () => {
    const p = line('alice', 'my password is hunter2');
    const r = line('bob', 'alice: change it', {
      replyTo: {
        msgid: p.msgid,
        parent: {
          id: p.id,
          nick: 'alice',
          type: 'message',
          text: 'my password is hunter2',
          userhost: 'alice!~a@host',
          self: false,
        },
      },
    });
    const w = mountWith([p, r]);
    expect(rowOf(w, r.id).find('.reply-quote .reply-text').text()).toContain('hunter2');
    useRedactionsStore().applyFrame({
      networkId: 1,
      bufferId: 9,
      target: '#chan',
      messageId: p.id,
      by: 'alice',
      self: false,
      time: T,
    });
    await nextTick();
    expect(rowOf(w, r.id).find('.reply-quote .reply-text').text()).toBe('<alice> message deleted');
    expect(rowOf(w, p.id).find('.body .deleted').text()).toBe('message deleted');
  });

  it('quotes a deleted parent as deleted, not as unavailable', () => {
    const p = line('alice', null as never, { redaction: { by: 'alice', time: T } });
    const r = line('bob', 'alice: still?', {
      replyTo: {
        msgid: p.msgid,
        parent: {
          id: p.id,
          nick: 'alice',
          type: 'message',
          text: '',
          userhost: 'alice!~a@host',
          self: false,
          redacted: true,
        },
      },
    });
    const w = mountWith([p, r]);
    expect(rowOf(w, r.id).find('.reply-quote .reply-text').text()).toBe('<alice> message deleted');
  });
});
