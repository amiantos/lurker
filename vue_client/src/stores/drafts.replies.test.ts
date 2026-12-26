// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSendWithAck: vi.fn<(payload: Record<string, unknown>) => Promise<{ ok: boolean }>>(() =>
    Promise.resolve({ ok: true }),
  ),
}));

import { socketSendWithAck } from '../composables/useSocket.js';
import { useDraftStore } from './drafts.js';
import { useBuffersStore } from './buffers.js';
import { useRepliesStore } from './replies.js';
import { bufferClosed, applyBufferRenamed } from '../lib/bufferLifecycle.js';
import { useRelayBotsStore } from './relayBots.js';
import { useIgnoresStore } from './ignores.js';
import type { DraftReply } from '../../../shared/replies.js';
import { announceBuffersOnTouch } from '../test-utils/announceBuffers.js';

// #chan is buffer 9 (beforeEach), and a buffer's key is its id.
const KEY = '9';
const REPLY = { messageId: 42, nick: 'alice', type: 'message', text: 'what time is it?' };
const fromServer = (over: Partial<DraftReply> = {}): DraftReply => ({
  messageId: 42,
  addressed: true,
  parent: {
    id: 42,
    nick: 'alice',
    type: 'message',
    text: 'what time is it?',
    userhost: null,
    self: false,
  },
  ...over,
});
const frames = () =>
  vi.mocked(socketSendWithAck).mock.calls.map((c) => c[0] as Record<string, unknown>);

describe('a draft’s reply', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // The composer is only ever a held buffer's.
    useBuffersStore().ensure(1, '#chan', 9);
    announceBuffersOnTouch(useDraftStore());
    vi.mocked(socketSendWithAck).mockClear();
    useDraftStore().resetTimers();
  });

  it('flushes with the draft, even with no text, and a cancel clears it', async () => {
    // One flush at a time per buffer: each waits for the last one's answer.
    const answered = () => Promise.resolve().then(() => Promise.resolve());
    const drafts = useDraftStore();
    useRepliesStore().start(KEY, REPLY);
    expect(drafts.hasDraft(1, '#chan')).toBe(true);
    drafts.flushBuffer(1, '#chan');
    expect(frames().at(-1)).toMatchObject({
      type: 'draft-set',
      networkId: 1,
      target: '#chan',
      body: '',
      reply: { messageId: 42, addressed: false },
    });
    await answered();
    drafts.setLocal(1, '#chan', 'alice: noon');
    useRepliesStore().markAddressed(KEY, 'alice');
    drafts.flushBuffer(1, '#chan');
    expect(frames().at(-1)).toMatchObject({
      body: 'alice: noon',
      reply: { messageId: 42, addressed: true },
    });
    await answered();
    useRepliesStore().cancel(KEY);
    drafts.setLocal(1, '#chan', '');
    drafts.flushBuffer(1, '#chan');
    expect(frames().at(-1)).toMatchObject({ type: 'draft-clear', networkId: 1, target: '#chan' });
  });

  it('comes back from the snapshot and another device’s update', () => {
    const drafts = useDraftStore();
    drafts.seed([{ networkId: 1, target: '#chan', body: '', reply: fromServer() }]);
    expect(useRepliesStore().forKey(KEY)).toEqual({ ...REPLY, self: false, addressed: true });
    expect(drafts.hasDraft(1, '#chan')).toBe(true);

    drafts.applyRemoteUpdate(1, '#chan', 'x', fromServer({ messageId: 7, addressed: false }));
    expect(useRepliesStore().forKey(KEY)?.messageId).toBe(7);
    // A frame with no reply key (an older server) leaves it; null clears it.
    drafts.applyRemoteUpdate(1, '#chan', 'y', undefined);
    expect(useRepliesStore().forKey(KEY)?.messageId).toBe(7);
    drafts.applyRemoteUpdate(1, '#chan', 'y', null);
    expect(useRepliesStore().forKey(KEY)).toBeNull();
  });

  // An unflushed local reply outranks an older remote copy, as unflushed text does.
  it('holds off a remote update and a snapshot until it has flushed', () => {
    const drafts = useDraftStore();
    useRepliesStore().start(KEY, REPLY);
    drafts.applyRemoteUpdate(1, '#chan', '', null);
    drafts.seed([]);
    expect(useRepliesStore().forKey(KEY)?.messageId).toBe(42);
  });

  it('rides the pagehide beacon', () => {
    const beacon = vi.fn<(url: string, data: Blob) => boolean>(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    useRepliesStore().start(KEY, REPLY);
    expect(useDraftStore().flushAllForBeacon()).toBe(true);
    const blob = beacon.mock.calls[0][1];
    return blob.text().then((json) => {
      expect(JSON.parse(json)).toMatchObject({
        drafts: [
          { networkId: 1, target: '#chan', body: '', reply: { messageId: 42, addressed: false } },
        ],
      });
    });
  });

  it('moves with a renamed buffer and goes with a closed one', () => {
    const drafts = useDraftStore();
    const { key } = useBuffersStore().ensure(1, 'bob', 9002)!;
    drafts.seed([{ networkId: 1, target: 'bob', body: '', reply: fromServer() }]);
    applyBufferRenamed({
      networkId: 1,
      from: 'bob',
      to: 'bobby',
      bufferId: useBuffersStore().findByTarget(1, 'bob')!.id!,
    });
    expect(useRepliesStore().forKey(key)?.messageId).toBe(42);
    expect(drafts.hasDraft(1, 'bobby')).toBe(true);
    bufferClosed(1, 'bobby');
    expect(useRepliesStore().forKey(key)).toBeNull();
  });

  // The server sends the line as stored; the composer names it as the timeline quotes it.
  it('names a relayed line’s speaker, and doesn’t quote someone ignored since', () => {
    const drafts = useDraftStore();
    useRelayBotsStore().byKey['1::bridgebot'] = { nick: 'bridgebot', pattern: '' } as never;
    const relayed = fromServer({
      parent: {
        id: 42,
        nick: 'bridgebot',
        type: 'message',
        text: '<alice> the release one',
        userhost: 'bridgebot!~b@host',
        self: false,
      },
    });
    drafts.applyRemoteUpdate(1, '#chan', 'alice: yes', relayed);
    expect(useRepliesStore().forKey(KEY)).toMatchObject({
      nick: 'alice',
      text: 'the release one',
      addressed: true,
    });

    useIgnoresStore().global = [
      {
        id: 1,
        createdAt: '',
        mask: 'mallory!*@*',
        channels: null,
        pattern: null,
        patternKind: 'substr',
        levels: ['ALL'],
        isExcept: false,
        expiresAt: null,
      },
    ] as never;
    drafts.applyRemoteUpdate(
      1,
      '#chan',
      '',
      fromServer({
        parent: {
          id: 9,
          nick: 'mallory',
          type: 'message',
          text: 'something rude',
          userhost: 'mallory!~m@host',
          self: false,
        },
      }),
    );
    expect(useRepliesStore().forKey(KEY)).toMatchObject({ nick: 'mallory', text: '' });
  });
});
