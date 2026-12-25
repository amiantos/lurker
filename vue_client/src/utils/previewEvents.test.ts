// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { previewableEventTexts } from './previewEvents.js';
import { useIgnoresStore } from '../stores/ignores.js';

const LINK = 'https://e.test/thing';

function event(over: Record<string, unknown>) {
  return { type: 'message', nick: 'alice', userhost: 'alice@host', text: `see ${LINK}`, ...over };
}

beforeEach(() => setActivePinia(createPinia()));

describe('previewableEventTexts — only what can render', () => {
  it('passes messages and actions through', () => {
    const got = previewableEventTexts([event({}), event({ type: 'action' })], 1, '#chan');
    expect(got).toHaveLength(2);
  });

  it('drops every event type that has no attachment renderer', () => {
    // These all carry a `text` (part and quit their reason, topic the topic), so a URL there
    // would cost a server fetch for a row that cannot show an attachment.
    const noise = ['quit', 'part', 'join', 'topic', 'notice', 'motd', 'nick', 'kick'].map((type) =>
      event({ type }),
    );
    expect(previewableEventTexts(noise, 1, '#chan')).toEqual([]);
  });

  it('tolerates junk in the array', () => {
    expect(previewableEventTexts([null, undefined, {}, event({ text: '' })], 1, '#chan')).toEqual(
      [],
    );
    expect(previewableEventTexts(null, 1, '#chan')).toEqual([]);
  });
});

describe('previewableEventTexts — ignoring is a veto on the FETCH', () => {
  function ignore(mask: string) {
    useIgnoresStore().byNetwork[1] = [
      {
        id: 1,
        createdAt: '2026-01-01T00:00:00Z',
        mask,
        channels: null,
        pattern: null,
        patternKind: 'substr',
        // `levels: []` compiles to a rule that hides nothing; a bare `/ignore mask` carries `ALL`.
        levels: ['ALL'],
        isExcept: false,
        expiresAt: null,
      },
    ];
  }

  it('does not ask about a link from an ignored sender', () => {
    // Ignores apply client-side at render time, after priming, so priming has to check them itself.
    ignore('spammer!*@*');
    const events = [event({ nick: 'spammer', userhost: 'spammer@bad.host' }), event({})];
    expect(previewableEventTexts(events, 1, '#chan')).toEqual([`see ${LINK}`]);
  });

  it('leaves everyone else alone', () => {
    ignore('someoneelse!*@*');
    expect(previewableEventTexts([event({})], 1, '#chan')).toHaveLength(1);
  });

  it('uses the FRAME network and target when the event carries none', () => {
    // A backlog frame names its network and target once, at the top; only live events repeat them.
    ignore('spammer!*@*');
    const fromBacklog = {
      type: 'message',
      nick: 'spammer',
      userhost: 'spammer@bad.host',
      text: 'x',
    };
    expect(previewableEventTexts([fromBacklog], 1, '#chan')).toEqual([]);
    // With no network to evaluate the ignore against, the event passes.
    expect(previewableEventTexts([fromBacklog], null, null)).toEqual(['x']);
  });
});
