// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { buildNickCandidates } from './nickCompletion.js';
// Display names (#607): matched by the start of any word; the nick is what comes back.
describe('buildNickCandidates — display names', () => {
  const buf = {
    target: '#c',
    members: [{ nick: 'amiantos' }, { nick: 'carol' }, { nick: 'brad_' }],
    speakers: {},
  };
  const nameOf = (nick: string) => (nick === 'amiantos' ? 'Brad Root' : null);

  it('matches the name and its words, and says which name matched', () => {
    expect(buildNickCandidates(buf, 'me', 'bra', null, nameOf)).toEqual([
      { nick: 'amiantos', recent: false, displayName: 'Brad Root' },
      { nick: 'brad_', recent: false },
    ]);
    expect(buildNickCandidates(buf, 'me', 'root', null, nameOf)).toEqual([
      { nick: 'amiantos', recent: false, displayName: 'Brad Root' },
    ]);
    expect(buildNickCandidates(buf, 'me', 'ami', null, nameOf)).toEqual([
      { nick: 'amiantos', recent: false, displayName: 'Brad Root' },
    ]);
  });

  it('is the old matcher without a name source', () => {
    expect(buildNickCandidates(buf, 'me', 'bra')).toEqual([{ nick: 'brad_', recent: false }]);
  });
});

// The own nick comes last even when it spoke most recently (#1496).
describe('buildNickCandidates — own nick', () => {
  const buf = {
    target: '#c',
    members: [{ nick: 'Me' }, { nick: 'mallory' }, { nick: 'zed' }, { nick: 'mona' }],
    speakers: {
      me: { nick: 'me', lastTime: 30 },
      mona: { nick: 'mona', lastTime: 20 },
    },
  };

  it('comes after speakers and members, in the member list spelling', () => {
    expect(buildNickCandidates(buf, 'me', 'm')).toEqual([
      { nick: 'mona', recent: true },
      { nick: 'mallory', recent: false },
      { nick: 'Me', recent: false },
    ]);
    expect(buildNickCandidates(buf, 'me', '').map((c) => c.nick)).toEqual([
      'mona',
      'mallory',
      'zed',
      'Me',
    ]);
  });

  it('is left out when the prefix does not match it', () => {
    expect(buildNickCandidates(buf, 'me', 'z')).toEqual([{ nick: 'zed', recent: false }]);
  });

  it('matches on its display name too', () => {
    const nameOf = (nick: string) => (nick === 'Me' ? 'Brad Root' : null);
    expect(buildNickCandidates(buf, 'me', 'root', null, nameOf)).toEqual([
      { nick: 'Me', recent: false, displayName: 'Brad Root' },
    ]);
  });

  it('is offered in a DM, which has no member list', () => {
    const dm = { target: 'carol', speakers: { carol: { nick: 'carol', lastTime: 1 } } };
    expect(buildNickCandidates(dm, 'me', '').map((c) => c.nick)).toEqual(['carol', 'me']);
  });

  // Before the names arrive, and after a part or a kick, the list is empty.
  it('is not offered in a channel whose member list lacks it', () => {
    expect(buildNickCandidates({ target: '#c', members: [] }, 'me', 'm')).toEqual([]);
    const left = { target: '&c', members: [{ nick: 'mallory' }] };
    expect(buildNickCandidates(left, 'me', 'm')).toEqual([{ nick: 'mallory', recent: false }]);
  });

  it('is not offered in a server buffer', () => {
    expect(buildNickCandidates({ target: ':server:1' }, 'me', '')).toEqual([]);
  });

  // Under rfc1459 `me[` and `me{` are one nick: once, and last.
  it('is told apart by the network fold', () => {
    const fold = (name: string) => name.toLowerCase().replaceAll('[', '{');
    const room = { target: '#c', members: [{ nick: 'me{' }, { nick: 'mona' }], speakers: {} };
    expect(buildNickCandidates(room, 'me[', 'm', null, null, fold).map((c) => c.nick)).toEqual([
      'mona',
      'me{',
    ]);
  });

  it('is not subject to the ignore list', () => {
    expect(buildNickCandidates(buf, 'me', 'me', () => true)).toEqual([
      { nick: 'Me', recent: false },
    ]);
  });
});
