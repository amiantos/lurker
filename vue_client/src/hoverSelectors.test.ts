// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// postcss-hover-media-feature loops forever on a `:hover` nested inside a
// pseudo-function (`:global(.line:hover) .x`): `vite` sits at 100% CPU with no
// error and no file name. Put the `:hover` outside: `.line:hover :deep(.x)`.
const SRC = new URL('.', import.meta.url).pathname;
const NESTED_HOVER = /:(?:global|deep|slotted|is|where|not|has)\([^)]*:hover/;

function styleFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return styleFiles(path);
    return /\.(vue|css)$/.test(name) ? [path] : [];
  });
}

// Scans the whole text because a selector can span lines. Comments may name
// the shape, so they are blanked first, keeping newlines so line numbers hold.
function offendersIn(file: string, text: string): string[] {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const found: string[] = [];
  for (const m of src.matchAll(new RegExp(NESTED_HOVER.source, 'g'))) {
    const line = src.slice(0, m.index).split('\n').length;
    found.push(`${file}:${line}  ${m[0].replace(/\s+/g, ' ')}`);
  }
  return found;
}

describe('stylesheets', () => {
  it('never nest :hover inside a pseudo-function', () => {
    const offenders = styleFiles(SRC).flatMap((file) =>
      offendersIn(relative(SRC, file), readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('catches the shape on one line or across several, and not in a comment', () => {
    expect(offendersIn('a.vue', ':global(.line:hover) .x {}')).toHaveLength(1);
    expect(offendersIn('a.vue', '.y {}\n:global(\n  .line:hover\n) .x {}')).toEqual([
      'a.vue:2  :global( .line:hover',
    ]);
    expect(offendersIn('a.vue', '/* not :global(.line:hover) */ .x:hover {}')).toEqual([]);
    expect(offendersIn('a.vue', '.line:hover :deep(.x) {}')).toEqual([]);
  });
});
