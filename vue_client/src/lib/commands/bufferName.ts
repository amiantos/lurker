// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `/name`: the name the user sees a channel or a person under (#1698). Kept by
// Lurker, never sent to the network.

import {
  METADATA_INVISIBLE_RE,
  METADATA_VALUE_MAX_CHARS,
} from '../../../../shared/metadataKeys.js';
import { stripFormatting } from '../../../../shared/textMatch.js';

export type NameCommand = { op: 'set'; value: string } | { op: 'reset' } | { error: string };

/** Why a name can't be saved, or null. The server refuses these without a word. */
export function nameRefusal(value: string): string | null {
  const max = METADATA_VALUE_MAX_CHARS['display-name'];
  if (value.length > max) return `a name is at most ${max} characters`;
  if (!stripFormatting(value).replace(METADATA_INVISIBLE_RE, '').trim()) {
    return 'that name would print nothing';
  }
  return null;
}

/** No argument takes the name away, as `/number` does. Inner spacing is kept. */
export function parseNameCommand(argLine: string): NameCommand {
  const value = argLine.trim();
  if (!value) return { op: 'reset' };
  const refused = nameRefusal(value);
  return refused ? { error: `/name: ${refused}` } : { op: 'set', value };
}
