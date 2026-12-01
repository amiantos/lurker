// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { closedNetworkRows } from './networkFold.js';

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
