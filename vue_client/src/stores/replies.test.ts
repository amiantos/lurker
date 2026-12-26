// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useRepliesStore } from './replies.js';
import { useBuffersStore } from './buffers.js';
import { useDraftStore } from './drafts.js';
import { bufferClosed, applyBufferRenamed } from '../lib/bufferLifecycle.js';

const REPLY = Object.freeze({ messageId: 42, nick: 'alice', type: 'message', text: 'hi' });

describe('pending replies across a buffer’s lifecycle', () => {
  beforeEach(() => setActivePinia(createPinia()));

  // Reopened later, a buffer must not still be "replying to" an old line.
  it('go with a closed buffer', () => {
    const replies = useRepliesStore();
    const foo = useBuffersStore().ensure(1, '#foo', 9001)!.key;
    const bar = useBuffersStore().ensure(1, '#bar', 9002)!.key;
    replies.start(foo, REPLY);
    replies.start(bar, REPLY);
    bufferClosed(1, '#foo');
    expect(replies.forKey(foo)).toBeNull();
    expect(replies.forKey(bar)).toMatchObject(REPLY);
  });

  it('follow a renamed buffer', () => {
    const replies = useRepliesStore();
    const { key } = useBuffersStore().ensure(1, 'alice', 9003)!;
    replies.start(key, REPLY);
    applyBufferRenamed({
      networkId: 1,
      from: 'alice',
      to: 'alice_',
      bufferId: useBuffersStore().findByTarget(1, 'alice')!.id!,
    });
    expect(replies.forKey(key)).toMatchObject(REPLY);
    expect(useDraftStore().hasDraft(1, 'alice_')).toBe(true);
    expect(useDraftStore().hasDraft(1, 'alice')).toBe(false);
  });
});
