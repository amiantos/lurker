// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `/alias` (#276), irssi's grammar: bare lists, a name alone lists by prefix,
// `-name` removes, a name and a body defines or replaces.

import { aliasKey, normalizeAliasName, type Alias } from '../../../../shared/aliases.js';
import { formatColumns } from './output.js';

export type AliasCommand =
  | { readonly kind: 'list'; readonly prefix: string }
  | { readonly kind: 'remove'; readonly name: string }
  | { readonly kind: 'set'; readonly name: string; readonly body: string }
  | { readonly kind: 'error'; readonly error: string };

export function parseAliasArgs(argLine: string): AliasCommand {
  const line = argLine.trim();
  if (!line) return { kind: 'list', prefix: '' };
  const space = line.search(/\s/);
  const first = space === -1 ? line : line.slice(0, space);
  const body = space === -1 ? '' : line.slice(space).trim();
  if (first.startsWith('-')) {
    if (body) return { kind: 'error', error: 'removing an alias takes its name and nothing else' };
    // aliasKey, not normalizeAliasName: a name that breaks the rules must still be removable.
    const name = aliasKey(first.slice(1));
    return name ? { kind: 'remove', name } : { kind: 'error', error: 'an alias needs a name' };
  }
  if (!body) return { kind: 'list', prefix: aliasKey(first) };
  const name = normalizeAliasName(first);
  return name.ok ? { kind: 'set', name: name.name, body } : { kind: 'error', error: name.error };
}

export function aliasListLines(aliases: readonly Alias[], prefix: string): string[] {
  const shown = aliases.filter((a) => a.name.startsWith(prefix));
  if (!shown.length) {
    return [
      prefix
        ? `no alias starts with "${prefix}".`
        : 'no aliases. /alias <name> <command> makes one.',
    ];
  }
  return [
    `aliases (${shown.length}):`,
    ...formatColumns(shown.map((a) => [`  /${a.name}`, a.body])),
  ];
}
