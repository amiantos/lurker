// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/**
 * Separator between the facts on a secondary line ("libera | #general").
 * A nick can carry a pipe ("brad|afk"), so always join with a space each side.
 */
export const META_SEPARATOR = '|';

/** A falsy part is omitted. */
export type MetaPart =
  | string
  | number
  | false
  | null
  | undefined
  | { text: string; tone?: 'good' | 'bad' | null; class?: string };

export function metaParts(
  parts: MetaPart[],
): Array<{ text: string; tone?: 'good' | 'bad' | null; class?: string }> {
  const out: Array<{ text: string; tone?: 'good' | 'bad' | null; class?: string }> = [];
  for (const p of parts) {
    if (!p) continue;
    out.push(typeof p === 'object' ? p : { text: String(p) });
  }
  return out;
}

/** Plain-text form; in a template, `<MetaLine>` renders the same parts. */
export function joinMeta(parts: MetaPart[]): string {
  return metaParts(parts)
    .map((p) => p.text)
    .join(` ${META_SEPARATOR} `);
}
