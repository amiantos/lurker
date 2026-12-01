// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { THEMED_KEYS, themedDefaults } from './settingsRegistry.js';
import { THEME_NAME_MAX, builtinThemes } from './themePresets.js';
import {
  THEME_FILE_MAX_BYTES,
  buildThemeFile,
  themeVarCycle,
  freeThemeName,
  parseThemeFile,
  serializeThemeFile,
  themeColorError,
  themeFileName,
} from './themeFile.js';

describe('themeColorError', () => {
  it('accepts the ways a color is written', () => {
    for (const ok of [
      '#fff',
      '#FFFA',
      '#212022',
      '#21202280',
      'white',
      'rebeccapurple',
      'transparent',
      'rgb(252, 252, 250)',
      'rgb(252 252 250 / 50%)',
      'hsl(210deg 40% 60%)',
      'oklch(0.7 0.15 30)',
      'color-mix(in oklab, var(--fg) 60%, var(--bg))',
      'color(display-p3 1 0.5 0)',
      'var(--accent)',
      ' var( --fg-muted ) ',
      'light-dark(#0000ff, #8888ff)',
    ]) {
      expect([ok, themeColorError(ok)]).toEqual([ok, '']);
    }
  });

  it('refuses anything that could load or read something', () => {
    for (const bad of [
      'url(https://example.com/pixel.gif)',
      'URL(//example.com/x)',
      'url("data:image/png;base64,AAAA")',
      'image-set(url(a.png) 1x)',
      'image(https://example.com/a.png)',
      'linear-gradient(red, blue)',
      'attr(data-x)',
      // Arithmetic needs `*`, and `/` beside `*` opens a comment: not worth it.
      'rgb(calc(10 * 2) 0 0)',
      'red /* x',
      'env(safe-area-inset-top)',
      'var(--bg, url(https://example.com/x))',
      // Not a theme colour's property: --mono is built from the font family,
      // which is free text, so this would paint whatever that says.
      'var(--mono)',
      // Custom property names are case-sensitive: this is not --bg.
      'var(--BG)',
      'color-mix(in srgb, var(--mono), red)',
      'var(--font-size)',
      // A theme colour, but one that is unset by default.
      'var(--self-fg)',
      'var(--event-join)',
      'var(--bg, red)',
      'color-mix(in srgb, red, url(x))',
      'red; background: url(x)',
      'red} body{background:url(x)',
      'expression(alert(1))',
      '(red)',
      'rgb(1 2 3',
      'rgb(1 2 3))',
      '#12',
      '#gggggg',
      'x'.repeat(101),
      '',
      '   ',
    ]) {
      expect([bad, themeColorError(bad) !== '']).toEqual([bad, true]);
    }
    for (const notText of [null, undefined, 7, ['#fff'], {}]) {
      expect(themeColorError(notText)).not.toBe('');
    }
  });

  describe('where there is a browser to ask', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('lets the engine say whether what is left is a color at all', () => {
      const supports = vi.fn<(property: string, value: string) => boolean>(
        (_property, value) => value !== 'banana' && value !== 'rgb(not-a-color)',
      );
      vi.stubGlobal('CSS', { supports });
      expect(themeColorError('banana')).toBe('is not a color this browser knows');
      expect(themeColorError('rgb(not-a-color)')).toBe('is not a color this browser knows');
      expect(themeColorError('white')).toBe('');
      expect(themeColorError('rgb(1 2 3)')).toBe('');
      expect(supports).toHaveBeenCalledWith('color', 'banana');
      // What the list refuses never reaches the engine, which would say yes.
      supports.mockClear();
      expect(themeColorError('url(https://example.com/p.gif)')).not.toBe('');
      expect(supports).not.toHaveBeenCalled();
    });
  });

  it('takes an empty value only where a setting has one', () => {
    expect(themeColorError('', true)).toBe('');
    expect(themeColorError('  ', true)).toBe('');
  });
});

describe('buildThemeFile', () => {
  it('writes every themed setting, in registry order, filling what a theme leaves out', () => {
    const file = buildThemeFile('Night', { 'look.color.bg': '#000000' }, '9.9.9');
    expect(file).toMatchObject({
      format: 'lurker-theme',
      version: 1,
      name: 'Night',
      lurker: '9.9.9',
    });
    expect(Object.keys(file.values)).toEqual([...THEMED_KEYS]);
    expect(file.values['look.color.bg']).toBe('#000000');
    expect(file.values['look.color.fg']).toBe(themedDefaults()['look.color.fg']);
  });

  it('writes a cleared color as its default, and leaves an empty-by-default one empty', () => {
    const file = buildThemeFile(
      'Cleared',
      { 'look.color.bg': '', 'look.color.message.self_fg': '', 'look.font.family': '' },
      '9.9.9',
    );
    expect(file.values['look.color.bg']).toBe(themedDefaults()['look.color.bg']);
    expect(file.values['look.color.message.self_fg']).toBe('');
    expect(file.values['look.font.family']).toBe('');
    expect(parseThemeFile(serializeThemeFile(file)).ok).toBe(true);
  });

  it('does not hand out the registry’s own arrays', () => {
    const file = buildThemeFile('Night', {}, '9.9.9');
    (file.values['look.nick.colors'] as string[]).push('#000000');
    expect(themedDefaults()['look.nick.colors']).not.toContain('#000000');
  });

  it('names the file after the theme', () => {
    expect(themeFileName('Gruvbox Dark')).toBe('gruvbox-dark.lurker-theme.json');
    expect(themeFileName('Café  Noir!')).toBe('cafe-noir.lurker-theme.json');
    expect(themeFileName('夜')).toBe('theme.lurker-theme.json');
  });
});

describe('parseThemeFile', () => {
  it('reads back what export wrote, for both built-ins', () => {
    for (const theme of builtinThemes()) {
      const text = serializeThemeFile(buildThemeFile(theme.name, theme.values, '9.9.9'));
      const parsed = parseThemeFile(text);
      expect(parsed).toEqual({ ok: true, name: theme.name, values: theme.values, dropped: [] });
    }
  });

  it('reads a bare {name, values}, and a file with only some settings', () => {
    const parsed = parseThemeFile(
      JSON.stringify({ name: ' Mine ', values: { 'look.color.bg': '#101010' } }),
    );
    expect(parsed).toEqual({
      ok: true,
      name: 'Mine',
      values: { 'look.color.bg': '#101010' },
      dropped: [],
    });
  });

  it('leaves out settings this Lurker does not theme, and says which', () => {
    const parsed = parseThemeFile(
      JSON.stringify({
        name: 'From the future',
        values: {
          'look.color.bg': '#101010',
          'look.color.not_yet': '#ffffff',
          // A real setting, but not part of a theme: a file must not reach it.
          'notifications.sound.enabled': true,
        },
      }),
    );
    expect(parsed).toMatchObject({
      ok: true,
      values: { 'look.color.bg': '#101010' },
      dropped: ['look.color.not_yet', 'notifications.sound.enabled'],
    });
  });

  it('passes over the font settings an older file holds, without counting them', () => {
    const parsed = parseThemeFile(
      JSON.stringify({
        name: 'From 2.8.0',
        values: {
          'look.color.bg': '#101010',
          'look.font.size': 18,
          'look.font.size.mobile': 16,
          'look.font.weight': 500,
          'look.font.smoothing_macos': true,
        },
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      name: 'From 2.8.0',
      values: { 'look.color.bg': '#101010' },
      dropped: [],
    });
  });

  it('refuses the whole file for one color that is not a color', () => {
    const hostile = [
      { 'look.color.bg': 'url(https://example.com/pixel.gif)' },
      { 'look.color.bg': '#101010', 'look.color.link': 'var(--bg, url(//example.com/x))' },
      { 'look.nick.colors': ['#ff0000', 'url(https://example.com/x)'] },
      { 'look.color.mirc_colors': ['image-set(url(x) 1x)'] },
      { 'look.color.bg': '' },
      { 'look.color.bg': 7 },
      { 'look.nick.colors': 'url(x)' },
    ];
    for (const values of hostile) {
      const parsed = parseThemeFile(JSON.stringify({ name: 'x', values }));
      expect([values, parsed.ok]).toEqual([values, false]);
    }
    const parsed = parseThemeFile(
      JSON.stringify({ name: 'x', values: { 'look.nick.colors': ['#ff0000', 'url(x)'] } }),
    );
    expect(parsed).toEqual({
      ok: false,
      error: 'look.nick.colors: color 2 uses a function that is not a color',
    });
  });

  it('refuses a font list that is not names, commas and quotes', () => {
    const font = (family: unknown) =>
      parseThemeFile(JSON.stringify({ name: 'x', values: { 'look.font.family': family } }));
    for (const ok of ['', 'Menlo', "'Input Mono', Menlo, monospace", '"Berkeley Mono"']) {
      expect([ok, font(ok).ok]).toEqual([ok, true]);
    }
    for (const bad of [
      // An unclosed quote would swallow the base style's stack after it.
      "'Menlo",
      'Menlo"',
      "'Input Mono, Menlo",
      "'a'b'",
      'url(https://example.com/p.gif) /*',
      'Menlo; } body { background: url(x)',
      'x) , url(y',
      'a/**/b',
      'x'.repeat(201),
      7,
    ]) {
      expect([bad, font(bad).ok]).toEqual([bad, false]);
    }
    // The pair the first of those was half of: a background that points at the
    // font variable, and a font that is not one.
    const pair = parseThemeFile(
      JSON.stringify({
        name: 'x',
        values: {
          'look.color.bg': 'var(--mono)',
          'look.font.family': 'url(https://example.com/p.gif) /*',
        },
      }),
    );
    expect(pair.ok).toBe(false);
  });

  it('refuses a theme whose colors point at each other, defaults included', () => {
    const file = (values: Record<string, unknown>) =>
      parseThemeFile(JSON.stringify({ name: 'x', values }));
    // Itself.
    expect(file({ 'look.color.bg': 'var(--bg)' })).toEqual({
      ok: false,
      error: 'look.color.bg points at a color that points back at it',
    });
    // Each other.
    expect(file({ 'look.color.fg': 'var(--accent)', 'look.color.accent': 'var(--fg)' }).ok).toBe(
      false,
    );
    // Through a default the file never mentions: the top bar's background is
    // var(--bg) unless a theme says otherwise.
    expect(file({ 'look.color.bg': 'var(--header-bg)' }).ok).toBe(false);
    // Through a mix.
    expect(
      file({ 'look.color.bg_soft': 'color-mix(in srgb, var(--embed-bg) 50%, #000000)' }).ok,
    ).toBe(false);
    // A chain that ends is fine, and so are the defaults as they stand.
    expect(file({ 'look.color.link': 'var(--accent)', 'look.color.accent': '#ff00ff' }).ok).toBe(
      true,
    );
    expect(themeVarCycle({})).toEqual([]);
    for (const builtin of builtinThemes()) expect(themeVarCycle(builtin.values)).toEqual([]);
  });

  it('keeps the own-message color empty, the one color that may be', () => {
    const parsed = parseThemeFile(
      JSON.stringify({ name: 'x', values: { 'look.color.message.self_fg': '' } }),
    );
    expect(parsed.ok).toBe(true);
  });

  it('refuses what is not a theme file', () => {
    for (const text of [
      'not json',
      'null',
      '[]',
      '"theme"',
      '{}',
      '{"name":"x"}',
      '{"name":"x","values":[]}',
      '{"name":"x","values":"y"}',
      '{"name":"x","values":{}}',
      '{"name":"x","values":{"nothing.known":1}}',
      'x'.repeat(THEME_FILE_MAX_BYTES + 1),
    ]) {
      expect([text.slice(0, 40), parseThemeFile(text).ok]).toEqual([text.slice(0, 40), false]);
    }
  });

  it('hands back no name when the file has none it could use', () => {
    const values = { 'look.color.bg': '#101010' };
    expect(parseThemeFile(JSON.stringify({ values }))).toMatchObject({ ok: true, name: '' });
    expect(parseThemeFile(JSON.stringify({ name: 7, values }))).toMatchObject({ name: '' });
    expect(
      parseThemeFile(JSON.stringify({ name: 'x'.repeat(THEME_NAME_MAX + 1), values })),
    ).toMatchObject({ name: '' });
  });
});

describe('freeThemeName', () => {
  it('keeps a free name and numbers a taken one, without regard to case', () => {
    expect(freeThemeName('Nord', [])).toBe('Nord');
    expect(freeThemeName('Nord', ['nord'])).toBe('Nord 2');
    expect(freeThemeName('Nord', ['NORD', 'Nord 2'])).toBe('Nord 3');
  });

  it('numbers a reserved name, and names a nameless theme', () => {
    expect(freeThemeName('Dark', [])).toBe('Dark 2');
    expect(freeThemeName('Monokai Plus', [])).toBe('Monokai Plus 2');
    expect(freeThemeName('', [])).toBe('Imported theme');
    expect(freeThemeName('  ', ['Imported theme'])).toBe('Imported theme 2');
  });

  it('stays inside the length limit when numbering', () => {
    const long = 'x'.repeat(THEME_NAME_MAX);
    const name = freeThemeName(long, [long]);
    expect(name).toHaveLength(THEME_NAME_MAX);
    expect(name.endsWith(' 2')).toBe(true);
  });
});
