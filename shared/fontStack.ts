// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What the UI's font-family is, from the two font settings: the base style
// (look.font.base), a kind of font that every device has, and in front of it
// an optional custom font (look.font.family). The custom font only shows
// where it is installed, and Safari hides installed fonts from pages
// altogether, so the base style decides how a shared theme reads everywhere
// else.

/** look.font.base's choices, each as the font stack it stands for. */
export const FONT_BASE_STACKS: Readonly<Record<string, string>> = Object.freeze({
  monospace: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  'sans-serif': "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  serif: "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Georgia, 'Times New Roman', serif",
});

export const DEFAULT_FONT_BASE = 'monospace';

// look.font.family's default before there was a base style. Every theme saved
// back then snapshotted it, and it ends in `monospace`, so read as a custom
// font it would beat any other base style its owner picks. It was never a
// choice of font; it is treated as none.
const LEGACY_DEFAULT_FAMILY = FONT_BASE_STACKS.monospace;

// An own key only: `constructor` is `in` every object.
function knownBase(base: unknown): string {
  return Object.hasOwn(FONT_BASE_STACKS, String(base)) ? String(base) : DEFAULT_FONT_BASE;
}

/** The font-family value for the two settings as stored. */
export function fontStack(family: unknown, base: unknown): string {
  const stack = FONT_BASE_STACKS[knownBase(base)];
  // A trailing comma (a half-typed list) would make the whole value invalid.
  const custom = String(family ?? '')
    .trim()
    .replace(/[,\s]+$/, '');
  if (!custom || custom === LEGACY_DEFAULT_FAMILY) return stack;
  return `${custom}, ${stack}`;
}

/**
 * The font-family of a monospace run inside a message (IRC's \x11), for a base
 * style as stored. Under a monospace base the run keeps the UI's own font
 * (`--mono`), custom font included; under any other it takes the monospace
 * stack.
 */
export function monospaceRunStack(base: unknown): string {
  return knownBase(base) === 'monospace' ? 'var(--mono)' : FONT_BASE_STACKS.monospace;
}
