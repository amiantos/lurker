// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A background written as oklch() or color-mix() computes to that form, not
// rgb(), and was read as dark whatever its lightness (#1521). happy-dom has
// no canvas to resolve one, so the resolver is stubbed: this covers that the
// scheme asks it.

import { describe, it, expect, vi } from 'vitest';
import { nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../lib/cssColor.js', async (original) => ({
  ...(await original<typeof import('../lib/cssColor.js')>()),
  resolveCssColor: (value: string) =>
    value === 'oklch(0.98 0 0)' ? { r: 250, g: 250, b: 250 } : null,
}));

import { useTheme } from './useTheme.js';
import { useSettingsStore } from '../stores/settings.js';

describe('useTheme — scheme of a non-rgb background', () => {
  it('reads a light oklch() background as light', async () => {
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) =>
      el === document.body
        ? ({ backgroundColor: 'oklch(0.98 0 0)' } as CSSStyleDeclaration)
        : real(el, pseudo),
    );
    setActivePinia(createPinia());
    useSettingsStore().values = { 'look.color.bg': 'oklch(98% 0 0)' } as never;
    useTheme();
    await nextTick();
    expect(document.documentElement.dataset.scheme).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');
  });
});
