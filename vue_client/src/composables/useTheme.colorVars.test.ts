// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REGISTRY } from '../../../shared/settingsRegistry.js';
import { parseThemeFile } from '../../../shared/themeFile.js';
import { COLOR_VARS } from './useTheme.js';

const mainCss = readFileSync(fileURLToPath(new URL('../assets/main.css', import.meta.url)), 'utf8');

describe('COLOR_VARS', () => {
  // A colour setting with no custom property is a setting that changes
  // nothing: it saves, exports and imports, and paints nowhere.
  it('gives every themed color setting a custom property', () => {
    const colors = REGISTRY.filter((o) => o.themed && o.type === 'color').map((o) => o.key);
    // Applied by the message renderer per nick, not through a property.
    const elsewhere = ['look.nick.self_color'];
    expect(colors.filter((k) => !COLOR_VARS[k] && !elsewhere.includes(k))).toEqual([]);
    for (const key of Object.keys(COLOR_VARS)) expect(colors).toContain(key);
  });

  it('names each property once', () => {
    const vars = Object.values(COLOR_VARS);
    expect(new Set(vars).size).toBe(vars.length);
  });

  // A panel's own background is read where nothing sets it: first paint, the
  // login screen. It has to be the panel's old colour there already, so each
  // has its default in main.css. The ones that default to empty (unset, so
  // their rule's fallback applies) must not be defined there.
  it('has the panel defaults in main.css, and leaves the empty ones unset', () => {
    const declared = (cssVar: string) => new RegExp(`^\\s*${cssVar}:`, 'm').test(mainCss);
    for (const cssVar of [
      '--buffer-bg',
      '--buffer-selected-bg',
      '--buffer-accent',
      '--buffer-border',
      '--buffer-connected',
      '--buffer-connecting',
      '--buffer-disconnected',
      '--header-bg',
      '--composer-bg',
      '--member-bg',
      '--member-away',
      '--header-fg',
      '--composer-fg',
      '--popup-bg',
      '--unread-marker',
      '--date-marker',
      '--time-fg',
      '--scrollbar',
      '--embed-bg',
    ]) {
      expect([cssVar, declared(cssVar)]).toEqual([cssVar, true]);
    }
    const emptyByDefault = REGISTRY.filter((o) => COLOR_VARS[o.key] && o.default === '').map(
      (o) => COLOR_VARS[o.key],
    );
    expect(emptyByDefault).toContain('--highlight-bg');
    // Every event line colour, the mention text and the selection pair.
    expect(emptyByDefault).toHaveLength(16);
    expect(emptyByDefault.filter(declared)).toEqual([]);
  });

  it('defaults every new color to something a theme file may carry', () => {
    const defaults = Object.fromEntries(
      REGISTRY.filter((o) => o.themed && COLOR_VARS[o.key]).map((o) => [o.key, o.default]),
    );
    const parsed = parseThemeFile(JSON.stringify({ name: 'Defaults', values: defaults }));
    expect(parsed.ok).toBe(true);
  });
});
