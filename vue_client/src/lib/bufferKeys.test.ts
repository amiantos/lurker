// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A buffer is named by its handle (`Buffer.key`) or its server id, never by a
// key built from its name: the server and the ircd spell one channel two ways,
// and a rename changes the name under whatever was keyed by it. The handle is
// minted in the buffers store and nowhere else, and nothing takes one apart.

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('..', import.meta.url));

// `${x}::${y}` (a key built from two parts) and `.split('::')` / `.indexOf('::')`
// (a key taken apart).
const BUILT = /\$\{[^}]*\}::\$\{/;
const PARSED = /(split|indexOf)\(['"]::['"]\)/;

// Where the pattern is something else. Each entry says what.
const ALLOWED: Record<string, string> = {
  'stores/buffers.ts': 'mints the handle; pending-join keys are folded channel names',
  'stores/whois.ts': 'keyed by nick',
  'stores/nickNotes.ts': 'keyed by nick',
  'stores/nickMetadata.ts': 'keyed by nick',
  'stores/relayBots.ts': 'keyed by nick',
  'composables/useSocket.ts': 'keyed by nick',
  'composables/useHighlightNotifier.ts': 'a throttle key, never looked up as a buffer',
  'components/modals/SearchModal.vue': 'a list row key',
  'components/modals/BookmarksModal.vue': 'a list row key',
  'views/DesktopChat.vue': 'a modal remount key',
  'views/MobileChat.vue': 'a modal remount key',
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    if (!/\.(ts|vue)$/.test(entry.name) || entry.name.endsWith('.test.ts')) return [];
    return [path];
  });
}

describe('buffer keys', () => {
  it('are not built from a name, or taken apart, outside the buffers store', () => {
    const found: string[] = [];
    const used = new Set<string>();
    for (const path of sources(SRC)) {
      const file = relative(SRC, path);
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*(\/\/|\*)/.test(line)) return;
          if (!BUILT.test(line) && !PARSED.test(line)) return;
          if (file in ALLOWED) used.add(file);
          else found.push(`${file}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(found).toEqual([]);
    // An entry nothing needs any more is a hole in the check.
    expect(Object.keys(ALLOWED).filter((file) => !used.has(file))).toEqual([]);
  });
});
