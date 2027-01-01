// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { matchSwitcherRows, smartSortRows, type SwitcherItem } from './switcherSort.js';

// sortKey mirrors QuickSwitcher's bufferSortKey.
function item(key: string, opts: Partial<SwitcherItem> = {}): SwitcherItem {
  const target = key.slice(key.indexOf('::') + 2);
  return {
    key,
    pinned: false,
    unread: 0,
    highlighted: 0,
    sortKey: target.replace(/^#+/, '').toLowerCase(),
    ...opts,
  };
}

function ranker(...mostRecentFirst: string[]) {
  return (key: string) => {
    const i = mostRecentFirst.indexOf(key);
    return i === -1 ? Infinity : i;
  };
}

const keys = (rows: SwitcherItem[]) => rows.map((r) => r.key);

describe('smartSortRows tier precedence', () => {
  it('orders recent → pinned → unread → alphabetical', () => {
    const rows = [
      item('1::#alp'),
      item('1::#unr', { unread: 3 }),
      item('1::#pin', { pinned: true }),
      item('1::#rec'),
    ];
    const out = smartSortRows(rows, { recencyRank: ranker('1::#rec') });
    expect(keys(out)).toEqual(['1::#rec', '1::#pin', '1::#unr', '1::#alp']);
  });

  it('keeps a recently-visited buffer on top even when it is pinned (recency wins)', () => {
    const rows = [item('1::#pin', { pinned: true }), item('1::#rec')];
    const out = smartSortRows(rows, { recencyRank: ranker('1::#rec') });
    expect(keys(out)).toEqual(['1::#rec', '1::#pin']);
  });

  it('keeps a recently-visited buffer above unread (recency wins)', () => {
    const rows = [item('1::#unr', { unread: 9 }), item('1::#rec')];
    const out = smartSortRows(rows, { recencyRank: ranker('1::#rec') });
    expect(keys(out)).toEqual(['1::#rec', '1::#unr']);
  });
});

describe('smartSortRows highlight tier (#1734)', () => {
  it('puts a highlighted buffer above a recently-visited one', () => {
    const rows = [item('1::#rec'), item('1::#hl', { unread: 4, highlighted: 1 })];
    const out = smartSortRows(rows, { recencyRank: ranker('1::#rec') });
    expect(keys(out)).toEqual(['1::#hl', '1::#rec']);
  });

  it('sorts by highlight count descending, then alphabetically, whatever the recency', () => {
    const rows = [
      item('1::#m', { highlighted: 2 }),
      item('1::#k', { highlighted: 2 }),
      item('1::#z', { highlighted: 5 }),
      item('1::#c', { highlighted: 1, unread: 90 }),
    ];
    const out = smartSortRows(rows, { recencyRank: ranker('1::#c', '1::#m') });
    expect(keys(out)).toEqual(['1::#z', '1::#k', '1::#m', '1::#c']);
  });
});

describe('smartSortRows recent tier', () => {
  it('sorts the recent tier most-recently-visited first', () => {
    const rows = [item('1::#a'), item('1::#b'), item('1::#c')];
    const out = smartSortRows(rows, { recencyRank: ranker('1::#c', '1::#a', '1::#b') });
    expect(keys(out)).toEqual(['1::#c', '1::#a', '1::#b']);
  });
});

describe('smartSortRows pinned tier', () => {
  it('alphabetises unvisited pins (the favourites shelf below recents)', () => {
    const rows = [
      item('1::#zeta', { pinned: true }),
      item('1::#alpha', { pinned: true }),
      item('1::#mu', { pinned: true }),
    ];
    const out = smartSortRows(rows, { recencyRank: ranker() });
    expect(keys(out)).toEqual(['1::#alpha', '1::#mu', '1::#zeta']);
  });
});

describe('smartSortRows unread tier', () => {
  it('sorts by unread count descending, then alphabetically', () => {
    const rows = [
      item('1::#m', { unread: 5 }),
      item('1::#k', { unread: 5 }),
      item('1::#c', { unread: 2 }),
    ];
    const out = smartSortRows(rows, { recencyRank: ranker() });
    expect(keys(out)).toEqual(['1::#k', '1::#m', '1::#c']);
  });
});

describe('smartSortRows alphabetical tier', () => {
  it('alphabetises by the normalised sort key (sigil-stripped, case-folded)', () => {
    const rows = [item('1::#Beta'), item('1::alpha'), item('1::#Gamma')];
    const out = smartSortRows(rows, { recencyRank: ranker() });
    expect(keys(out)).toEqual(['1::alpha', '1::#Beta', '1::#Gamma']);
  });
});

describe('matchSwitcherRows', () => {
  const row = (networkName: string, label: string) => ({ networkName, label });
  const rows = [
    row('libera', '#senpai'),
    row('libera', '#soju'),
    row('libera', '[server]'),
    row('oftc', '#libreoffice'),
    row('oftc', '#debian'),
    row('Rizon', 'Liberty'),
  ];
  const names = (list: { networkName: string; label: string }[]) =>
    list.map((r) => `${r.networkName}/${r.label}`);

  it('a network word lists that network, behind rows matching by name', () => {
    const { byName, byNetwork } = matchSwitcherRows(rows, 'lib');
    expect(names(byName)).toEqual(['oftc/#libreoffice', 'Rizon/Liberty']);
    expect(names(byNetwork)).toEqual(['libera/#senpai', 'libera/#soju', 'libera/[server]']);
  });

  // #1698: a channel under a name of the user's own answers to both.
  it('a row with an alias matches by either name', () => {
    const named = [
      { networkName: 'libera', label: 'Side room', alias: '#senpai' },
      ...rows.slice(1),
    ];
    expect(matchSwitcherRows(named, 'side').byName).toEqual([named[0]]);
    expect(matchSwitcherRows(named, 'senp').byName).toEqual([named[0]]);
    expect(matchSwitcherRows(named, 'room senp').byName).toEqual([named[0]]);
  });

  it('every word must match, each against name or network', () => {
    const { byName, byNetwork } = matchSwitcherRows(rows, 'lib sen');
    expect(names(byName)).toEqual([]);
    expect(names(byNetwork)).toEqual(['libera/#senpai']);
  });

  it('word order and extra spaces do not matter', () => {
    expect(names(matchSwitcherRows(rows, 'sen   lib').byNetwork)).toEqual(['libera/#senpai']);
  });

  it('a row matching by name alone stays a name match', () => {
    const { byName, byNetwork } = matchSwitcherRows(rows, 'deb');
    expect(names(byName)).toEqual(['oftc/#debian']);
    expect(names(byNetwork)).toEqual([]);
  });

  it('matches a mixed-case network name', () => {
    expect(names(matchSwitcherRows(rows, 'riz').byNetwork)).toEqual(['Rizon/Liberty']);
  });

  it('matches nothing when a word is found nowhere', () => {
    const { byName, byNetwork } = matchSwitcherRows(rows, 'lib nope');
    expect(byName).toEqual([]);
    expect(byNetwork).toEqual([]);
  });
});
