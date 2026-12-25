// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Parser for /xdcc (#1085), in EasyXdcc's verbs (the HexChat plugin).
// EasyXdcc's start/stop/auto/save/load/purge are left out: the queue lives on
// the server. A pack's `#` is the XDCC pack sigil, not a channel.

import { isSinglePeerTarget } from '../../../../shared/channels.js';
import { XDCC_MAX_PACKS } from '../../../../shared/xdcc.js';

export type XdccCommand =
  | { kind: 'add'; bot: string; packs: number[] }
  /** `packs` null drops the bot's whole queue. */
  | { kind: 'remove'; bot: string; packs: number[] | null }
  | { kind: 'queue'; bot: string | null }
  | { kind: 'error'; message: string };

export const XDCC_USAGE =
  'usage: /xdcc add <bot> <pack> · /xdcc addl <bot> <first> <last> · ' +
  '/xdcc addm <bot> <pack> <pack>… · /xdcc queue [<bot>] · ' +
  '/xdcc rmp|rmpl|rmpm <bot> … · /xdcc rmbot <bot>';

function parseBot(raw: string | undefined): string | null {
  const n = (raw || '').trim();
  if (!n || n.startsWith('=') || !isSinglePeerTarget(n)) return null;
  return n;
}

function parsePack(raw: string | undefined): number | null {
  const m = /^#?(\d{1,9})$/.exec((raw || '').trim());
  return m ? Number(m[1]) : null;
}

// null past XDCC_MAX_PACKS, checked before the array is built.
function range(first: number, last: number): number[] | null {
  const lo = Math.min(first, last);
  const hi = Math.max(first, last);
  if (hi - lo + 1 > XDCC_MAX_PACKS) return null;
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

const TOO_MANY = `at most ${XDCC_MAX_PACKS} packs at a time`;

function parsePackOrRange(raw: string): number[] | 'too many' | null {
  const m = /^#?(\d{1,9})-#?(\d{1,9})$/.exec(raw.trim());
  if (m) return range(Number(m[1]), Number(m[2])) ?? 'too many';
  const one = parsePack(raw);
  return one === null ? null : [one];
}

function packsFor(verb: 'one' | 'range' | 'many', args: string[]): number[] | { error: string } {
  if (verb === 'range') {
    const [a, b] = [parsePack(args[0]), parsePack(args[1])];
    if (a === null || b === null || args.length !== 2) return { error: 'needs <first> <last>' };
    return range(a, b) ?? { error: TOO_MANY };
  }
  if (args.length === 0) return { error: 'needs a pack number' };
  if (verb === 'one' && args.length !== 1) return { error: 'takes one pack; addm takes several' };
  const packs: number[] = [];
  for (const a of args) {
    const p = parsePackOrRange(a);
    if (p === 'too many') return { error: TOO_MANY };
    if (!p) return { error: `"${a}" is not a pack number` };
    if (packs.length + p.length > XDCC_MAX_PACKS) return { error: TOO_MANY };
    packs.push(...p);
  }
  return packs.filter((p, i) => packs.indexOf(p) === i);
}

const VERBS: Record<string, { op: 'add' | 'remove'; verb: 'one' | 'range' | 'many' }> = {
  add: { op: 'add', verb: 'one' },
  addl: { op: 'add', verb: 'range' },
  addm: { op: 'add', verb: 'many' },
  rmp: { op: 'remove', verb: 'one' },
  rmpl: { op: 'remove', verb: 'range' },
  rmpm: { op: 'remove', verb: 'many' },
};

export function parseXdccCommand(argLine: string): XdccCommand {
  const [rawVerb, ...rest] = argLine.trim().split(/\s+/).filter(Boolean);
  const verb = (rawVerb || '').toLowerCase();
  if (!verb) return { kind: 'queue', bot: null };
  if (verb === 'queue' || verb === 'list') {
    if (rest.length > 1) return { kind: 'error', message: XDCC_USAGE };
    if (rest.length === 0) return { kind: 'queue', bot: null };
    const bot = parseBot(rest[0]);
    return bot ? { kind: 'queue', bot } : { kind: 'error', message: `"${rest[0]}" is not a nick` };
  }
  if (verb === 'rmbot') {
    const bot = parseBot(rest[0]);
    if (!bot || rest.length !== 1) return { kind: 'error', message: 'rmbot needs a bot nick' };
    return { kind: 'remove', bot, packs: null };
  }
  const spec = VERBS[verb];
  if (!spec) return { kind: 'error', message: XDCC_USAGE };
  const bot = parseBot(rest[0]);
  if (!bot) {
    return {
      kind: 'error',
      message: rest[0] ? `"${rest[0]}" is not a nick` : `${verb} needs a bot nick`,
    };
  }
  const packs = packsFor(spec.verb, rest.slice(1));
  if (!Array.isArray(packs)) return { kind: 'error', message: `${verb} ${packs.error}` };
  return spec.op === 'add' ? { kind: 'add', bot, packs } : { kind: 'remove', bot, packs };
}
