// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import type { DisplayRow } from './collapseDisplay.js';
import { collapseDisplay, headedType } from './collapseDisplay.js';

function msg({
  id,
  nick,
  time,
  type = 'message',
  self = false,
}: {
  id: number;
  nick: string;
  time: string;
  type?: string;
  self?: boolean;
}): DisplayRow {
  return {
    m: { id, nick, time, type, self },
    key: id,
  };
}

function consolidation({ time, key = 'cons:k' }: { time: string; key?: string }): DisplayRow {
  return { consolidation: true, time, key };
}

function divider({
  kind = 'unread',
  key = 'd:k',
}: { kind?: string; key?: string } = {}): DisplayRow {
  return { divider: kind, key };
}

// ISO to HH:MM, so rows within one minute share a displayed time.
const minuteFormat = (iso: string | undefined): string => (iso ? iso.slice(11, 16) : '');

// The compact layout's run types (#1180): the rule MessageList passes.
const compactTypes = headedType;

describe('collapseDisplay — author collapsing', () => {
  it('flags consecutive plain messages from the same nick', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T10:00:30Z' }),
      msg({ id: 3, nick: 'alice', time: '2026-05-16T10:01:00Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[0].continuationAuthor).toBeUndefined();
    expect(rows[1].continuationAuthor).toBe(true);
    expect(rows[2].continuationAuthor).toBe(true);
  });

  it('does not collapse across different nicks', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'bob', time: '2026-05-16T10:00:30Z' }),
      msg({ id: 3, nick: 'alice', time: '2026-05-16T10:01:00Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows.every((r) => !r.continuationAuthor)).toBe(true);
  });

  it('folds nick case: ChanServ and chanserv are one run, as their colour is one', () => {
    const rows = [
      msg({ id: 1, nick: 'ChanServ', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'chanserv', time: '2026-05-16T10:00:10Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[1].continuationAuthor).toBe(true);
  });

  it('folds the relay bot’s case too: Bridge and bridge carry one alice', () => {
    const rows = [
      {
        m: {
          id: 1,
          nick: 'alice',
          time: '2026-05-16T10:00:00Z',
          type: 'message',
          relayBot: 'Bridge',
          relaySource: 'discord',
        },
        key: 1,
      },
      {
        m: {
          id: 2,
          nick: 'alice',
          time: '2026-05-16T10:00:10Z',
          type: 'message',
          relayBot: 'bridge',
          relaySource: 'discord',
        },
        key: 2,
      },
    ] as DisplayRow[];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[1].continuationAuthor).toBe(true);
  });

  it('does not collapse self vs. non-self messages from the same nick', () => {
    // Self color and hashed nick color differ.
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z', self: false }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T10:00:10Z', self: true }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[1].continuationAuthor).toBeUndefined();
  });

  it('breaks the run when the gap exceeds authorWindowMs', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T10:30:00Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[1].continuationAuthor).toBeUndefined();
  });

  it('breaks the run when time goes BACKWARD (bouncer replay of an old line)', () => {
    // Rows carry server-time. A negative delta must not read as within the window.
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T08:00:00Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[1].continuationAuthor).toBeUndefined();
  });

  it('does not collapse action / notice rows even from the same nick', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z', type: 'action' }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T10:00:10Z', type: 'action' }),
      msg({ id: 3, nick: 'alice', time: '2026-05-16T10:00:20Z', type: 'notice' }),
      msg({ id: 4, nick: 'alice', time: '2026-05-16T10:00:30Z', type: 'notice' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows.every((r) => !r.continuationAuthor)).toBe(true);
  });

  // The compact layout (#1180). Actions name their own actor and stay anchors.
  it('collapses consecutive notices from one nick when collapseTypes admits them', () => {
    const rows = [
      msg({ id: 1, nick: 'bot', time: '2026-05-16T10:00:00Z', type: 'notice' }),
      msg({ id: 2, nick: 'bot', time: '2026-05-16T10:00:10Z', type: 'notice' }),
      msg({ id: 3, nick: 'bot', time: '2026-05-16T10:00:20Z', type: 'notice' }),
      msg({ id: 4, nick: 'bot', time: '2026-05-16T10:00:30Z', type: 'action' }),
      msg({ id: 5, nick: 'bot', time: '2026-05-16T10:00:40Z', type: 'action' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      collapseTypes: compactTypes,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows.map((r) => !!r.continuationAuthor)).toEqual([false, true, true, false, false]);
  });

  // The server buffer's own text has no nick; `authorOf` tells two networks'
  // system lines apart.
  it('folds nick-less rows by the caption authorOf gives them', () => {
    const rows = [
      msg({ id: 1, nick: '', time: '2026-05-16T10:00:00Z', type: 'motd' }),
      msg({ id: 2, nick: '', time: '2026-05-16T10:00:10Z', type: 'motd' }),
      { m: { id: 3, time: '2026-05-16T10:00:20Z', type: 'system', scope: 'net:A' }, key: 3 },
      { m: { id: 4, time: '2026-05-16T10:00:30Z', type: 'system', scope: 'net:A' }, key: 4 },
      { m: { id: 5, time: '2026-05-16T10:00:40Z', type: 'system', scope: 'net:B' }, key: 5 },
    ] as DisplayRow[];
    collapseDisplay(rows, {
      collapseAuthors: true,
      collapseTypes: compactTypes,
      authorOf: (m) => m.nick || String((m as { scope?: string }).scope ?? ''),
      authorWindowMs: 5 * 60_000,
    });
    expect(rows.map((r) => !!r.continuationAuthor)).toEqual([false, true, false, true, false]);
  });

  // A notice says "not a reply to talk back to", so the type is part of the
  // run's identity (the apps' MessageGrouping rule).
  it('never joins a notice to a message run, or the reverse', () => {
    const rows = [
      msg({ id: 1, nick: 'bot', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'bot', time: '2026-05-16T10:00:10Z', type: 'notice' }),
      msg({ id: 3, nick: 'bot', time: '2026-05-16T10:00:20Z', type: 'notice' }),
      msg({ id: 4, nick: 'bot', time: '2026-05-16T10:00:30Z' }),
      msg({ id: 5, nick: 'bot', time: '2026-05-16T10:00:40Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      collapseTypes: compactTypes,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows.map((r) => !!r.continuationAuthor)).toEqual([false, false, true, false, true]);
  });

  it('keeps the window and the self split for notice runs', () => {
    const rows = [
      msg({ id: 1, nick: 'bot', time: '2026-05-16T10:00:00Z', type: 'notice' }),
      msg({ id: 2, nick: 'bot', time: '2026-05-16T10:30:00Z', type: 'notice' }),
      msg({ id: 3, nick: 'bot', time: '2026-05-16T10:30:10Z', type: 'notice', self: true }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      collapseTypes: compactTypes,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows.every((r) => !r.continuationAuthor)).toBe(true);
  });

  it('collapseTypes alone (authors off) collapses nothing', () => {
    const rows = [
      msg({ id: 1, nick: 'bot', time: '2026-05-16T10:00:00Z', type: 'notice' }),
      msg({ id: 2, nick: 'bot', time: '2026-05-16T10:00:10Z', type: 'notice' }),
    ];
    collapseDisplay(rows, { collapseTypes: compactTypes, collapseTimestamps: true });
    expect(rows.every((r) => !r.continuationAuthor)).toBe(true);
  });

  it('breaks the run on a system event between two messages', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'bob', time: '2026-05-16T10:00:05Z', type: 'join' }),
      msg({ id: 3, nick: 'alice', time: '2026-05-16T10:00:10Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[2].continuationAuthor).toBeUndefined();
  });

  it('breaks the run on a divider', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      divider({ kind: 'unread' }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T10:00:30Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[2].continuationAuthor).toBeUndefined();
  });

  it('breaks the run on a consolidation summary row', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      consolidation({ time: '2026-05-16T10:00:10Z' }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T10:00:20Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
    });
    expect(rows[2].continuationAuthor).toBeUndefined();
  });
});

describe('collapseDisplay — timestamp collapsing', () => {
  it('hides repeated formatted time strings across consecutive rows', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:05Z' }),
      msg({ id: 2, nick: 'bob', time: '2026-05-16T10:00:30Z' }),
      msg({ id: 3, nick: 'carol', time: '2026-05-16T10:00:55Z' }),
      msg({ id: 4, nick: 'dave', time: '2026-05-16T10:01:10Z' }),
    ];
    collapseDisplay(rows, {
      collapseTimestamps: true,
      formatTime: minuteFormat,
    });
    expect(rows[0].continuationTime).toBeUndefined();
    expect(rows[1].continuationTime).toBe(true);
    expect(rows[2].continuationTime).toBe(true);
    expect(rows[3].continuationTime).toBeUndefined();
  });

  it('also applies across system rows and consolidation rows', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'bob', time: '2026-05-16T10:00:10Z', type: 'join' }),
      consolidation({ time: '2026-05-16T10:00:30Z' }),
      msg({ id: 3, nick: 'carol', time: '2026-05-16T10:00:45Z' }),
    ];
    collapseDisplay(rows, {
      collapseTimestamps: true,
      formatTime: minuteFormat,
    });
    expect(rows[0].continuationTime).toBeUndefined();
    expect(rows[1].continuationTime).toBe(true);
    expect(rows[2].continuationTime).toBe(true);
    expect(rows[3].continuationTime).toBe(true);
  });

  it('resets on a divider so the next row re-shows its time', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      divider({ kind: 'unread' }),
      msg({ id: 2, nick: 'bob', time: '2026-05-16T10:00:10Z' }),
    ];
    collapseDisplay(rows, {
      collapseTimestamps: true,
      formatTime: minuteFormat,
    });
    expect(rows[2].continuationTime).toBeUndefined();
  });

  it('does not flag when the format string is empty (time column hidden)', () => {
    // look.buffer.time_format='' makes formatTime return '', which would
    // otherwise match every adjacent row.
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'bob', time: '2026-05-16T10:00:10Z' }),
    ];
    collapseDisplay(rows, {
      collapseTimestamps: true,
      formatTime: () => '',
    });
    expect(rows.every((r) => !r.continuationTime)).toBe(true);
  });
});

describe('collapseDisplay — continuation rows participate in time chain', () => {
  // A continuationAuthor row hides only the nick and still renders its time,
  // so the time chain must track it.
  it('flags continuationAuthor rows as continuationTime when times match', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T10:00:30Z' }),
      msg({ id: 3, nick: 'bob', time: '2026-05-16T10:00:45Z' }),
    ];
    collapseDisplay(rows, {
      collapseAuthors: true,
      authorWindowMs: 5 * 60_000,
      collapseTimestamps: true,
      formatTime: minuteFormat,
    });
    expect(rows[1].continuationAuthor).toBe(true);
    expect(rows[1].continuationTime).toBe(true);
    expect(rows[2].continuationTime).toBe(true);
  });
});

describe('collapseDisplay — bypass', () => {
  it('returns rows unchanged when both flags are off', () => {
    const rows = [
      msg({ id: 1, nick: 'alice', time: '2026-05-16T10:00:00Z' }),
      msg({ id: 2, nick: 'alice', time: '2026-05-16T10:00:10Z' }),
    ];
    const result = collapseDisplay(rows, {});
    expect(result).toBe(rows);
    expect(rows.every((r) => !r.continuationAuthor && !r.continuationTime)).toBe(true);
  });
});
