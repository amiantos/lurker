// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { closedNetworkRows, isNetworkOpen, stepVisit } from './networkFold.js';

describe('stepVisit', () => {
  const none = { open: null, last: null };
  const at = (networkId: number | null, favorite = false) => ({ networkId, favorite });

  it('opens the network you arrive in', () => {
    expect(stepVisit(none, at(2))).toEqual({ open: 2, last: 2 });
    expect(stepVisit({ open: 1, last: 1 }, at(2))).toEqual({ open: 2, last: 2 });
  });

  it('ends the visit on a favorite, wherever it lives', () => {
    expect(stepVisit({ open: 1, last: 1 }, at(2, true))).toEqual(none);
    expect(stepVisit({ open: 1, last: 1 }, at(1, true))).toEqual(none);
  });

  it('ends the visit on the system buffer', () => {
    expect(stepVisit({ open: 1, last: 1 }, at(null))).toEqual(none);
  });

  it('changes nothing with no buffer at all', () => {
    const state = { open: 1, last: 1 };
    expect(stepVisit(state, null)).toBe(state);
  });

  it('opens the network again when you come back from a favorite', () => {
    const away = stepVisit({ open: 1, last: 1 }, at(2, true));
    expect(stepVisit(away, at(1))).toEqual({ open: 1, last: 1 });
  });

  it('opens nothing when you start on a favorite', () => {
    expect(stepVisit(none, at(2, true))).toEqual(none);
  });

  // The chevron ended the visit: moving on inside the network is not arriving.
  it('leaves an ended visit ended while you stay in the network', () => {
    const ended = { open: null, last: 1 };
    expect(stepVisit(ended, at(1))).toBe(ended);
  });

  it('starts a new visit when you come back from another network', () => {
    const away = stepVisit({ open: null, last: 1 }, at(2));
    expect(stepVisit(away, at(1))).toEqual({ open: 1, last: 1 });
  });
});

describe('isNetworkOpen', () => {
  const net = (over: Partial<Parameters<typeof isNetworkOpen>[0]> = {}) =>
    isNetworkOpen({ id: 1, collapsed: false, openNetworkId: null, ...over });

  it('is open by default', () => {
    expect(net()).toBe(true);
  });

  it('is closed once folded by hand', () => {
    expect(net({ collapsed: true })).toBe(false);
    expect(net({ collapsed: true, openNetworkId: 2 })).toBe(false);
  });

  it('shows a folded network open for a visit', () => {
    expect(net({ collapsed: true, openNetworkId: 1 })).toBe(true);
  });
});

describe('closedNetworkRows', () => {
  const buf = (target: string, unread = 0, highlighted = 0, muted = false) => ({
    target,
    unread,
    highlighted,
    muted,
  });
  type B = ReturnType<typeof buf>;
  // The list's rule: a muted row never colours as unread.
  let active = '';
  const rules = {
    isUnread: (b: B) => b.unread > 0 && !b.muted,
    isActive: (b: B) => b.target === active,
  };
  beforeEach(() => (active = ''));
  const listed = (bufs: B[]) => closedNetworkRows(bufs, rules).map((r) => r.target);

  it('lists nothing for a quiet network', () => {
    expect(listed([buf('#a'), buf('#b')])).toEqual([]);
  });

  it('lists the unread buffers (#1533)', () => {
    expect(listed([buf('#a', 3), buf('#b'), buf('#c', 4)])).toEqual(['#a', '#c']);
  });

  it('lists a highlighted buffer', () => {
    expect(listed([buf('#a'), buf('#b', 5, 1), buf('bob', 2, 2)])).toEqual(['#b', 'bob']);
  });

  it('lists the buffer you are in', () => {
    active = '#b';
    expect(listed([buf('#a'), buf('#b'), buf('#c')])).toEqual(['#b']);
  });

  it('keeps the listed rows in the order given', () => {
    expect(listed([buf('#z', 1), buf('#m'), buf('#a', 1, 1)])).toEqual(['#z', '#a']);
  });

  it('leaves out a muted channel with only plain unreads, and lists it for a highlight', () => {
    expect(listed([buf('#busy', 40, 0, true)])).toEqual([]);
    expect(listed([buf('#busy', 40, 1, true)])).toEqual(['#busy']);
  });
});
