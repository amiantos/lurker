// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { watchEffect } from 'vue';
import { useSettingsStore } from '../stores/settings.js';
import { useViewport } from './useViewport.js';
import { parseComputedRgb, parseHex } from '../lib/color.js';
import { bumpThemeEpoch, resolveCssColor } from '../lib/cssColor.js';
import { fontStack, monospaceRunStack } from '../../../shared/fontStack.js';
import { COLOR_VARS } from '../../../shared/themeColorVars.js';

export { COLOR_VARS };

let installed = false;

// color-scheme hint for UA chrome, from the effective background.
// BT.601 luma above 140 reads as a light surface.
function schemeFromLuma(r: number, g: number, b: number): 'light' | 'dark' {
  return 0.299 * r + 0.587 * g + 0.114 * b > 140 ? 'light' : 'dark';
}

// Hex fallback where computed style is unavailable (jsdom).
function colorSchemeFor(bg: string): 'light' | 'dark' {
  const rgb = parseHex(bg);
  if (!rgb) return 'dark';
  return schemeFromLuma(rgb.r, rgb.g, rgb.b);
}

// Colour settings are free text, not necessarily hex, so read the body's
// computed background, which resolves any colour form, including the vars
// this watchEffect just wrote.
function computedColorScheme(fallbackBg: string): 'light' | 'dark' {
  const resolved = document.body ? getComputedStyle(document.body).backgroundColor : '';
  // parseComputedRgb rejects zero alpha (a transparent body). oklch() and
  // color-mix() do not compute to rgb(), so resolveCssColor paints them.
  const rgb = parseComputedRgb(resolved || '') ?? resolveCssColor(resolved || '', document.body);
  if (rgb) return schemeFromLuma(rgb.r, rgb.g, rgb.b);
  return colorSchemeFor(fallbackBg);
}

export function useTheme(): void {
  if (installed) return;
  installed = true;
  const settings = useSettingsStore();
  const { isMobile } = useViewport();
  const root = document.documentElement;

  watchEffect(() => {
    for (const [key, cssVar] of Object.entries(COLOR_VARS)) {
      root.style.setProperty(cssVar, String(settings.effective(key)));
    }
    // The browser's own selection colours cannot be written as a value, so
    // the ::selection rule applies only while a theme sets one.
    root.classList.toggle(
      'custom-selection',
      !!String(settings.effective('look.color.selection_bg') ?? '').trim() ||
        !!String(settings.effective('look.color.selection_fg') ?? '').trim(),
    );
    // --mono is the UI font, monospace or not.
    root.style.setProperty(
      '--mono',
      fontStack(settings.effective('look.font.family'), settings.effective('look.font.base')),
    );
    // What a \x11 monospace run in a message is drawn in.
    root.style.setProperty(
      '--monospace-run',
      monospaceRunStack(settings.effective('look.font.base')),
    );
    const fontSizeKey = isMobile.value ? 'look.font.size.mobile' : 'look.font.size';
    root.style.setProperty('--font-size', `${settings.effective(fontSizeKey)}px`);
    root.style.setProperty('--font-weight', String(settings.effective('look.font.weight')));
    const macSmoothing = !!settings.effective('look.font.smoothing_macos');
    root.style.setProperty(
      '--font-smoothing-webkit',
      macSmoothing ? 'subpixel-antialiased' : 'auto',
    );
    root.style.setProperty('--font-smoothing-moz', 'auto');
    root.style.setProperty(
      '--modern-group-gap',
      `${settings.effective('look.message.modern.group_gap')}px`,
    );
    root.style.setProperty(
      '--modern-line-height',
      String(Number(settings.effective('look.message.modern.line_height')) / 100),
    );
    root.style.setProperty(
      '--modern-indent',
      `${settings.effective('look.message.modern.indent')}ch`,
    );
    // Nick column (#1405): the track floor includes a cell's 1ch of padding;
    // a minimum over the maximum is the maximum.
    const nickMax = Number(settings.effective('look.message.traditional.nick_column_max')) || 0;
    const nickMin = Number(settings.effective('look.message.traditional.nick_column_min')) || 0;
    const nickFloor = nickMax > 0 ? Math.min(nickMin, nickMax) : nickMin;
    root.style.setProperty('--nick-col-min', nickFloor > 0 ? `${nickFloor + 1}ch` : '0px');
    root.style.setProperty('--nick-col-max', nickMax > 0 ? `${nickMax}ch` : 'none');
    const scheme = computedColorScheme(String(settings.effective('look.color.bg')));
    root.style.colorScheme = scheme;
    // For scheme-dependent rules that are not theme colours, such as the
    // shadow under floating surfaces (#1521).
    root.dataset.scheme = scheme;
    bumpThemeEpoch();
  });
}
