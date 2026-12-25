// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A /me relayed by a marked bot (#1684) is drawn as the speaker's action,
// whether the bot sent a real action with its envelope inside or spelled it
// out in a message (`[source] * nick waves`).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import MessageList from './MessageList.vue';
import { useBuffersStore } from '../../stores/buffers.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useRelayBotsStore } from '../../stores/relayBots.js';
import { useContextMenu } from '../../composables/useContextMenu.js';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

function line(id: number, nick: string, text: string, type = 'message') {
  return {
    id,
    networkId: 1,
    bufferId: 9,
    target: '#chan',
    type,
    nick,
    text,
    self: false,
    time: new Date(Date.UTC(2026, 9, 8, 12, id, 0)).toISOString(),
  };
}

let wrapper: VueWrapper | null = null;

describe('MessageList: a relayed /me', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const networks = useNetworksStore();
    networks.networks = [{ id: 1, name: 'testnet' }] as never;
    networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
    useRelayBotsStore().applyUpdate(1, 'bridge', true, '');
    const b = useBuffersStore().ensure(1, '#chan', 9);
    b.messages = [
      line(1, 'bridge', '[rizon] * alice waves'),
      line(2, 'bridge', '[discord] <bob> shrugs', 'action'),
      line(3, 'bridge', '* carol@oftc nods'),
      line(4, 'bridge', 'reconnects', 'action'),
      line(5, 'bridge', '[rizon] <alice> * not an action'),
      // IRCv3 RELAYMSG (#1700): from an unmarked bot, named by the server.
      {
        ...line(6, 'dana/web', 'hello'),
        relay: { bot: 'ergobridge', nick: 'dana', source: 'web' },
      },
      {
        ...line(7, 'dana/web', 'waves', 'action'),
        relay: { bot: 'ergobridge', nick: 'dana', source: 'web' },
      },
    ] as never;
    // A local carol@oftc is nobody the bridge spoke for.
    b.members = [
      { nick: 'bridge', modes: [], away: false },
      { nick: 'carol@oftc', modes: ['o'], away: false },
    ] as never;
    b.joined = true;
    b.hasMoreOlder = false;
    b.lastReadId = 999;
    networks.activeKey = '1::#chan';
    wrapper = mount(MessageList, { attachTo: document.body });
  });
  afterEach(() => {
    useContextMenu().close();
    wrapper?.unmount();
    wrapper = null;
  });

  const row = (id: number) => {
    const el = wrapper!.find(`[data-msg-id="${id}"]`).element;
    return {
      prefix: el.querySelector('.prefix')?.textContent?.trim(),
      source: el.querySelector('.relay-via')?.textContent?.trim() ?? null,
      body: el.querySelector('.body')?.textContent?.replace(/\s+/g, ' ').trim(),
    };
  };

  it('draws a spelled-out /me as the speaker’s action', () => {
    // The speaker, then where they are from: `alice [rizon] waves`.
    expect(row(1)).toEqual({ prefix: '*', source: '[rizon]', body: 'alice [rizon]waves' });
    expect(row(3)).toEqual({ prefix: '*', source: null, body: 'carol@oftc nods' });
  });

  it('draws a real action with the envelope inside as the speaker’s', () => {
    expect(row(2)).toEqual({ prefix: '*', source: '[discord]', body: 'bob [discord]shrugs' });
  });

  // The name is the relay's, not a channel member's: drawn as a relayed
  // speaker's is, with the relay's own menu behind it.
  it('draws the speaker as a relayed name, apart from the words', () => {
    const el = wrapper!.find('[data-msg-id="3"]').element;
    const name = el.querySelector('.body .nick-ref');
    expect(name?.textContent).toBe('carol@oftc');
    // The local carol@oftc holds op; the relayed one shows no rank.
    expect(name?.querySelector('.mode-glyph')).toBeNull();
  });

  it('draws a RELAYMSG line as its speaker, with no mark on the bot (#1700)', () => {
    expect(row(6)).toEqual({ prefix: 'dana', source: '[web]', body: '[web]hello' });
    expect(row(7)).toEqual({ prefix: '*', source: '[web]', body: 'dana [web]waves' });
    const via = wrapper!.find('[data-msg-id="6"]').element.querySelector('.relay-via');
    expect(via?.getAttribute('title')).toBe('Relayed via ergobridge');
  });

  // A marked bot's speaker can be another bridge, so its menu offers the
  // mark. The network named a RELAYMSG speaker: a mark there would land on
  // whoever holds that name on IRC.
  it('offers no relay mark on a RELAYMSG speaker', async () => {
    const menu = useContextMenu();
    const labels = async (id: number) => {
      menu.close();
      await wrapper!.find(`[data-msg-id="${id}"] .nick-ref`).trigger('click');
      return menu.state.items.map((item) => item.label).filter(Boolean);
    };
    expect(await labels(5)).toEqual([
      'Reply to alice',
      'Copy Nickname',
      'Mark relay bot',
      'View Profile…',
    ]);
    expect(await labels(6)).toEqual(['Reply to dana', 'Copy Nickname', 'View Profile…']);
    expect(await labels(7)).toEqual(['Reply to dana', 'Copy Nickname', 'View Profile…']);
  });

  it('leaves the bot’s own action, and speech that opens with a star, as they are', () => {
    expect(row(4)).toEqual({ prefix: '*', source: null, body: 'bridge reconnects' });
    expect(row(5)).toMatchObject({ prefix: 'alice', source: '[rizon]' });
    expect(row(5).body).toContain('* not an action');
  });
});
