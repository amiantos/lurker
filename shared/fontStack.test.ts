// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from 'vitest';
import { getOption } from './settingsRegistry.js';
import { DEFAULT_FONT_BASE, FONT_BASE_STACKS, fontStack, monospaceRunStack } from './fontStack.js';

const MONO = FONT_BASE_STACKS.monospace;

describe('fontStack', () => {
  it('is the base style’s stack when no font is named', () => {
    expect(fontStack('', 'monospace')).toBe(MONO);
    expect(fontStack('   ', 'serif')).toBe(FONT_BASE_STACKS.serif);
    expect(fontStack(undefined, 'sans-serif')).toBe(FONT_BASE_STACKS['sans-serif']);
  });

  it('puts a named font in front of the base style', () => {
    expect(fontStack("'Input Mono'", 'monospace')).toBe(`'Input Mono', ${MONO}`);
    expect(fontStack('Inter, Helvetica', 'sans-serif')).toBe(
      `Inter, Helvetica, ${FONT_BASE_STACKS['sans-serif']}`,
    );
    // A half-typed list must not turn the whole value into an invalid one.
    expect(fontStack('Inter, ', 'serif')).toBe(`Inter, ${FONT_BASE_STACKS.serif}`);
  });

  it('reads the old default stack, which every older theme saved, as no font', () => {
    const old = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    expect(fontStack(old, 'monospace')).toBe(MONO);
    // Without this the old stack's own `monospace` would win and the choice would do nothing.
    expect(fontStack(old, 'sans-serif')).toBe(FONT_BASE_STACKS['sans-serif']);
  });

  it('falls back to monospace for a value it does not know', () => {
    expect(fontStack('', 'fantasy')).toBe(MONO);
    expect(fontStack('', undefined)).toBe(MONO);
  });

  it('has a stack for every choice the setting offers, each ending in its generic', () => {
    const opt = getOption('look.font.base');
    expect(opt?.type).toBe('enum');
    expect(opt?.themed).toBe(true);
    expect(opt?.default).toBe(DEFAULT_FONT_BASE);
    const choices = opt?.type === 'enum' ? opt.choices : [];
    expect([...choices].toSorted()).toEqual(Object.keys(FONT_BASE_STACKS).toSorted());
    for (const choice of choices) expect(FONT_BASE_STACKS[choice].endsWith(choice)).toBe(true);
    expect(getOption('look.font.family')?.default).toBe('');
  });
});

describe('monospaceRunStack', () => {
  it('keeps the UI font under a monospace base, so a custom one carries', () => {
    expect(monospaceRunStack('monospace')).toBe('var(--mono)');
  });

  it('is the monospace stack under any other base', () => {
    expect(monospaceRunStack('sans-serif')).toBe(MONO);
    expect(monospaceRunStack('serif')).toBe(MONO);
  });

  it('reads a value it does not know as the default, like fontStack', () => {
    expect(monospaceRunStack('comic')).toBe('var(--mono)');
    expect(monospaceRunStack(undefined)).toBe('var(--mono)');
    // An inherited key is not a base style.
    expect(monospaceRunStack('constructor')).toBe('var(--mono)');
    expect(fontStack('', 'constructor')).toBe(MONO);
  });
});
