// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useRepliesStore } from './replies.js';
import { useBuffersStore } from './buffers.js';
import { useDraftStore } from './drafts.js';
import { bufferClosed, bufferRenamed } from '../lib/bufferLifecycle.js';

const REPLY = Object.freeze({ messageId: 42, nick: 'alice', type: 'message', text: 'hi' });

describe('pending replies across a buffer’s lifecycle', () => {
  beforeEach(() => setActivePinia(createPinia()));

  // Reopened later, a buffer must not still be "replying to" an old line.
  it('go with a closed buffer', () => {
    const replies = useRepliesStore();
    useBuffersStore().ensure(1, '#foo');
    useBuffersStore().ensure(1, '#bar');
    replies.start('1::#foo', REPLY);
    replies.start('1::#bar', REPLY);
    bufferClosed(1, '#foo');
    expect(replies.forKey('1::#foo')).toBeNull();
    expect(replies.forKey('1::#bar')).toMatchObject(REPLY);
  });

  it('follow a renamed buffer', () => {
    const replies = useRepliesStore();
    const { key } = useBuffersStore().ensure(1, 'alice');
    replies.start(key, REPLY);
    bufferRenamed(1, 'alice', 'alice_');
    expect(replies.forKey(key)).toMatchObject(REPLY);
    expect(useDraftStore().hasDraft(1, 'alice_')).toBe(true);
    expect(useDraftStore().hasDraft(1, 'alice')).toBe(false);
  });
});
