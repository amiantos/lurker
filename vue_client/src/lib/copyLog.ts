// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Copies a selection out of the message list as IRC log lines (#608): the
// browser's own copy of the row grid puts each cell on its own line.

import type { ConsolidationGroup, NickEntry, RenameEntry } from '../../../shared/consolidate.js';
import {
  messageLogLine,
  stamped,
  type LogLineContext,
  type LogMessage,
} from '../../../shared/logLine.js';
import { limitPhrase } from '../utils/consolidate.js';

export type { LogMessage };

export interface LogRow<M extends LogMessage> {
  m?: M;
  divider?: string;
  dateStr?: string;
  consolidation?: boolean;
  groups?: ConsolidationGroup[];
  time?: string;
}

export interface LogContext<M extends LogMessage> extends LogLineContext<M> {
  modePhrase(g: ConsolidationGroup): string;
}

const GROUP_WORDS: Partial<Record<ConsolidationGroup['kind'], string>> = {
  joined: ' joined',
  left: ' left',
  reconnected: ' reconnected',
  joinedAndLeft: ' joined briefly',
  rehosted: ' changed host',
};

function consolidationBody<M extends LogMessage>(
  groups: ConsolidationGroup[],
  ctx: LogContext<M>,
): string {
  return groups
    .map((g) => {
      let out = '';
      g.visible.forEach((item, i) => {
        if (i > 0) out += i === g.visible.length - 1 && g.hidden === 0 ? ' and ' : ', ';
        out +=
          g.kind === 'renamed'
            ? `${(item as RenameEntry).from} → ${(item as RenameEntry).to}`
            : (item as NickEntry).nick;
      });
      if (g.hidden > 0) out += `, and ${g.hidden} ${g.hidden === 1 ? 'other' : 'others'}`;
      if (g.kind === 'limitSet' || g.kind === 'limitRemoved')
        return limitPhrase(g, ctx.modeWords !== false);
      return out + (GROUP_WORDS[g.kind] ?? (g.letter ? ctx.modePhrase(g) : ''));
    })
    .join('; ');
}

// Null for a row a log has no line for (the unread, away and cleared markers).
export function logLine<M extends LogMessage>(row: LogRow<M>, ctx: LogContext<M>): string | null {
  if (row.divider) return row.divider === 'date' && row.dateStr ? `--- ${row.dateStr} ---` : null;
  if (row.consolidation) {
    return stamped(ctx.time(row.time), `-- ${consolidationBody(row.groups ?? [], ctx)}`);
  }
  return row.m ? messageLogLine(row.m, ctx) : null;
}

// Matches every element MessageList draws for a render row, one each, in order.
const ROW_SELECTOR = '.line, .unread-divider, .presence-divider, .date-divider, .cleared-divider';
// A selection that stays inside one cell is left to the browser's own copy.
const CELL_SELECTOR =
  ':scope > .time, :scope > .prefix, :scope > .body, :scope > .head > .prefix, :scope > .head > .relay-source, :scope > .head > .time';

// Hidden (the compact layout hides an unheaded row's leading time) or
// user-select: none (an avatar's initial).
function unselectable(node: Node, within: Element): boolean {
  const view = within.ownerDocument.defaultView;
  for (let el = node.parentElement; el && view; el = el.parentElement) {
    const style = view.getComputedStyle(el);
    if (style.display === 'none' || style.userSelect === 'none') return true;
    if (el === within) break;
  }
  return false;
}

// A range that only reaches the edge of `el` (a triple-click ending at the
// start of the next row) intersects it and selects nothing in it.
export function touches(range: Range, el: Element): boolean {
  if (!range.intersectsNode(el)) return false;
  const doc = el.ownerDocument;
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    const part = doc.createRange();
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    if (part.toString().trim() !== '' && !unselectable(node, el)) return true;
  }
  return false;
}

// Strips the line breaks at a selection's edges: a triple-click runs on to
// the next row, and Chrome copies one break for it, Safari one more per hover
// button. Edge spaces with no line break stay.
export function trimBlankEdges(text: string): string {
  return text.replace(/^\s*\n\s*|\s*\n\s*$/g, '');
}

export interface RowSelection {
  // Row elements in the scroller, for the caller to check against its own row
  // count before trusting an index.
  total: number;
  // Indexes into the render rows, first to last with selected text. A row
  // between them is covered even with no text (an image-only line).
  indexes: number[];
  // The selection is part of a single cell of a single row. A whole line (a
  // triple-click) does not count.
  withinCell: boolean;
}

const BODY_EXTRAS = '.reply-quote, .attachments, .reaction-row, .time';

// True for a triple-click: the selection runs from the start of the words past
// their end. A drag across the same words ends inside them and stays a part,
// which is how a line that is only a link gets copied.
function wholeLine(range: Range, row: Element): boolean {
  const body = row.querySelector(':scope > .body');
  if (!body) return false;
  const doc = row.ownerDocument;
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let first: Node | null = null;
  let last: Node | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim() || node.parentElement?.closest(BODY_EXTRAS)) continue;
    if (unselectable(node, body)) continue;
    first ??= node;
    last = node;
  }
  if (!first || !last) return false;
  const words = doc.createRange();
  words.setStart(first, 0);
  words.setEnd(last, last.textContent?.length ?? 0);
  return (
    range.compareBoundaryPoints(Range.START_TO_START, words) <= 0 &&
    range.compareBoundaryPoints(Range.END_TO_END, words) > 0
  );
}

export function rowsInSelection(root: Element, range: Range): RowSelection {
  const rows = Array.from(root.children).filter((el) => el.matches(ROW_SELECTOR));
  let first = rows.findIndex((el) => range.intersectsNode(el));
  let last = rows.findLastIndex((el) => range.intersectsNode(el));
  while (first !== -1 && first <= last && !touches(range, rows[first]!)) first++;
  while (last > first && !touches(range, rows[last]!)) last--;
  const indexes: number[] = [];
  for (let i = first; i !== -1 && i <= last; i++) indexes.push(i);
  let withinCell = false;
  if (indexes.length === 1) {
    const row = rows[indexes[0]!]!;
    const cells = Array.from(row.querySelectorAll(CELL_SELECTOR));
    withinCell = cells.filter((cell) => touches(range, cell)).length <= 1 && !wholeLine(range, row);
  }
  return { total: rows.length, indexes, withinCell };
}
