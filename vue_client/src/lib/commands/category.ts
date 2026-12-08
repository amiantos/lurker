// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Parser for /category (#1531): make, rename, delete and order custom
// categories, and file buffers in them. Pure, like the other command parsers;
// MessageInput resolves names against the stores.
//
// Arguments are quote-aware (tokenizeArgs), so a name with a space is
// `"Side Projects"`. Where the grammar leaves no doubt, the quotes may be left
// off: `/category add Side Projects` names one category.

import { tokenizeArgs } from './tokenize.js';

export type CategoryCommand =
  | { kind: 'list' }
  | { kind: 'add'; name: string }
  | { kind: 'rename'; name: string; to: string }
  | { kind: 'remove'; name: string }
  | { kind: 'order'; name: string; position: number }
  // The words after `move`, unquoted and in order. The last names the
  // category and an earlier one the buffer, but an unquoted two-word category
  // looks the same as a buffer and a category, so the caller, which knows the
  // categories, tells them apart (see splitMoveArgs).
  | { kind: 'move'; words: string[] }
  | { kind: 'unmove'; buffer: string | null }
  | { kind: 'error'; message: string };

const ADD = new Set(['add', 'new', 'create']);
const REMOVE = new Set(['remove', 'rm', 'del', 'delete']);

const USAGE =
  'usage: /category [list] · add <name> · rename <name> <new name> · remove <name> · ' +
  'order <name> <position> · move [buffer] <name> · unmove [buffer]';

const err = (message: string): CategoryCommand => ({ kind: 'error', message });

export function parseCategoryCommand(argLine: string): CategoryCommand {
  const [sub = '', ...rest] = tokenizeArgs(argLine || '');
  const verb = sub.toLowerCase();
  // A subcommand that takes one name takes the rest of the line as typed,
  // apostrophes and all (`add Mom's Stuff`), unless it opens with a quote.
  const raw = (argLine || '').trim().slice(sub.length).trim().replace(/\s+/g, ' ');
  const quoted = /^["']/.test(raw);
  const joined = quoted ? rest.join(' ').trim() : raw;

  if (!verb || verb === 'list' || verb === 'ls') return { kind: 'list' };

  if (ADD.has(verb)) {
    return joined ? { kind: 'add', name: joined } : err('usage: /category add <name>');
  }

  if (verb === 'rename') {
    // Two names, so a space in either needs its quotes.
    if (rest.length !== 2 || !rest[0].trim() || !rest[1].trim()) {
      return err('usage: /category rename <name> <new name> (quote a name with spaces)');
    }
    return { kind: 'rename', name: rest[0].trim(), to: rest[1].trim() };
  }

  if (REMOVE.has(verb)) {
    return joined ? { kind: 'remove', name: joined } : err('usage: /category remove <name>');
  }

  if (verb === 'order') {
    const position = Number(quoted ? rest[rest.length - 1] : raw.split(' ').pop());
    const name = quoted ? rest.slice(0, -1).join(' ').trim() : raw.replace(/\s*\S+$/, '');
    if (!name || !Number.isInteger(position) || position < 1) {
      return err('usage: /category order <name> <position> (1 is the top)');
    }
    return { kind: 'order', name, position };
  }

  if (verb === 'move') {
    const words = rest.map((w) => w.trim()).filter(Boolean);
    return words.length ? { kind: 'move', words } : err('usage: /category move [buffer] <name>');
  }

  if (verb === 'unmove') {
    if (rest.length > 1) return err('usage: /category unmove [buffer]');
    return { kind: 'unmove', buffer: rest[0]?.trim() || null };
  }

  return err(`unknown subcommand "${sub}". ${USAGE}`);
}

/**
 * Which of `/category move`'s words name the buffer and which the category.
 * All of them together, when that is a category: the buffer is the one the
 * command was typed in. Otherwise the first is the buffer and the rest the
 * category. `isCategory` answers for a name, without case.
 */
export function splitMoveArgs(
  words: readonly string[],
  isCategory: (name: string) => boolean,
): { buffer: string | null; category: string } {
  const all = words.join(' ');
  if (words.length === 1 || isCategory(all)) return { buffer: null, category: all };
  return { buffer: words[0], category: words.slice(1).join(' ') };
}
