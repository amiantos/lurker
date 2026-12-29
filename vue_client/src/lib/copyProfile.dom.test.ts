// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Which profile rows a selection covers (#1736), on a list shaped like the card's.

import { describe, it, expect, afterEach } from 'vitest';
import { profileLines, profileRowsInSelection } from './copyProfile.js';

let root: HTMLElement | null = null;

function build(): HTMLElement {
  root = document.createElement('dl');
  root.innerHTML =
    '<dt data-row="real">Real name</dt><dd data-row="real">Bob Example</dd>' +
    '<dt data-row="hostmask">Hostmask</dt><dd data-row="hostmask"><code>bob!u@h.test</code><button></button></dd>' +
    '<dt data-row="idle">Idle</dt><dd data-row="idle">5m</dd>';
  document.body.appendChild(root);
  return root;
}

function cell(el: Element, tag: string, id: string): Text {
  let node: Node = el.querySelector(`${tag}[data-row="${id}"]`)!;
  while (node.firstChild) node = node.firstChild;
  return node as Text;
}

function range(from: [Node, number], to: [Node, number]): Range {
  const r = document.createRange();
  r.setStart(from[0], from[1]);
  r.setEnd(to[0], to[1]);
  return r;
}

afterEach(() => {
  root?.remove();
  root = null;
});

describe('profileRowsInSelection', () => {
  it('takes every row from the first selected word to the last', () => {
    const el = build();
    const picked = profileRowsInSelection(
      el,
      range([cell(el, 'dd', 'real'), 4], [cell(el, 'dd', 'idle'), 1]),
    );
    expect(picked).toEqual({ ids: ['real', 'hostmask', 'idle'], withinCell: false });
  });

  it('pairs a label with its own value', () => {
    const el = build();
    const picked = profileRowsInSelection(
      el,
      range([cell(el, 'dt', 'hostmask'), 0], [cell(el, 'dd', 'hostmask'), 3]),
    );
    expect(picked).toEqual({ ids: ['hostmask'], withinCell: false });
  });

  it('leaves a selection inside one value to the browser', () => {
    const el = build();
    const text = cell(el, 'dd', 'hostmask');
    expect(profileRowsInSelection(el, range([text, 0], [text, 3]))).toEqual({
      ids: ['hostmask'],
      withinCell: true,
    });
  });

  it('does not take the next row a triple-click runs on to', () => {
    const el = build();
    const picked = profileRowsInSelection(
      el,
      range([cell(el, 'dd', 'real'), 0], [el.querySelector('dt[data-row="hostmask"]')!, 0]),
    );
    expect(picked).toEqual({ ids: ['real'], withinCell: true });
  });

  it('finds nothing in a selection of no words', () => {
    const el = build();
    const text = cell(el, 'dd', 'real');
    expect(profileRowsInSelection(el, range([text, 3], [text, 4])).ids).toEqual([]);
  });
});

describe('profileLines', () => {
  it('writes one line per value', () => {
    expect(
      profileLines([
        { id: 'real', label: 'Real name', values: ['Bob'], whois: true },
        { id: 'also', label: 'Also', values: ['is a bot', 'is away'], whois: true },
      ]),
    ).toEqual(['Real name: Bob', 'Also: is a bot', 'Also: is away']);
  });
});
