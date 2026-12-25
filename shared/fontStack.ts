// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The UI's font-family: an optional custom font (look.font.family) in front of
// a base stack (look.font.base). Safari hides installed fonts from pages, so
// the base decides how a shared theme reads where the custom font is missing.

export const FONT_BASE_STACKS: Readonly<Record<string, string>> = Object.freeze({
  monospace: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  'sans-serif': "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  serif: "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Georgia, 'Times New Roman', serif",
});

export const DEFAULT_FONT_BASE = 'monospace';

// Older saved themes snapshotted this as look.font.family. It ends in
// `monospace` and would override any other base, so it counts as no custom font.
const LEGACY_DEFAULT_FAMILY = FONT_BASE_STACKS.monospace;

// An own key only: `constructor` is `in` every object.
function knownBase(base: unknown): string {
  return Object.hasOwn(FONT_BASE_STACKS, String(base)) ? String(base) : DEFAULT_FONT_BASE;
}

export function fontStack(family: unknown, base: unknown): string {
  const stack = FONT_BASE_STACKS[knownBase(base)];
  // A trailing comma would make the whole font-family value invalid.
  const custom = String(family ?? '')
    .trim()
    .replace(/[,\s]+$/, '');
  if (!custom || custom === LEGACY_DEFAULT_FAMILY) return stack;
  return `${custom}, ${stack}`;
}

/**
 * For a monospace run inside a message (IRC's \x11). Under a monospace base
 * the run keeps the UI's font, custom font included.
 */
export function monospaceRunStack(base: unknown): string {
  return knownBase(base) === 'monospace' ? 'var(--mono)' : FONT_BASE_STACKS.monospace;
}
