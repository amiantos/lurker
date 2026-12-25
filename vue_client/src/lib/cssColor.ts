// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Resolves any CSS colour the browser accepts to sRGB. Colour settings are
// free text (hex, rgb(), oklch(), var(--fg)).

import { ref } from 'vue';
import { parseComputedRgb, parseHex } from './color.js';
import type { RGB } from './color.js';

/**
 * Non-hex values go through a probe span appended to `host`, so var() resolves
 * against the live theme there. A computed value kept in a non-rgb form (oklch,
 * color(srgb …)) is normalised through a 1×1 canvas.
 */
export function resolveCssColor(value: string, host: HTMLElement | null): RGB | null {
  const v = value.trim();
  if (!v) return null;
  const hex = parseHex(v);
  if (hex) return hex;
  if (!host || typeof document === 'undefined') return null;
  if (typeof CSS !== 'undefined' && CSS.supports && !CSS.supports('color', v)) return null;
  const probe = document.createElement('span');
  probe.style.color = v;
  // An unparseable value leaves the property empty.
  if (!probe.style.color) return null;
  host.appendChild(probe);
  const computedColor = getComputedStyle(probe).color;
  host.removeChild(probe);
  const rgb = parseComputedRgb(computedColor);
  if (rgb) return rgb;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = computedColor;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    // Transparent: no colour, as with parseComputedRgb's zero-alpha refusal.
    if (d[3] === 0) return null;
    return { r: d[0], g: d[1], b: d[2] };
  } catch {
    return null;
  }
}

// Bumped by useTheme on each write of the theme's custom properties, so a
// colour resolved through one of them is resolved again.
export const themeEpoch = ref(0);
let epochCount = 0;
export function bumpThemeEpoch(): void {
  // Assigned, not incremented in place: the caller is a watchEffect, and
  // reading the ref there would make it depend on its own write.
  themeEpoch.value = ++epochCount;
}

const resolved = new Map<string, RGB | null>();
let resolvedEpoch = -1;

/**
 * Null for a value that names no colour. Reactive on the theme; a non-hex
 * value is resolved once per theme and cached.
 */
export function themeColor(value: string | null | undefined): RGB | null {
  const v = value?.trim();
  if (!v) return null;
  const hex = parseHex(v);
  if (hex) return hex;
  const epoch = themeEpoch.value;
  if (epoch !== resolvedEpoch) {
    resolved.clear();
    resolvedEpoch = epoch;
  }
  if (resolved.has(v)) return resolved.get(v) ?? null;
  const rgb = typeof document === 'undefined' ? null : resolveCssColor(v, document.body);
  resolved.set(v, rgb);
  return rgb;
}

/**
 * Whether `value` is exactly `var(cssVar)`. The colour picker checks a
 * setting's default with it: a default that points back at the key being
 * edited would close a loop on reset.
 */
export function refersToVar(value: unknown, cssVar: string | undefined): boolean {
  if (typeof value !== 'string' || !cssVar) return false;
  const m = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value.trim());
  return !!m && m[1] === cssVar;
}

/**
 * Whether `value` mentions `cssVar` anywhere, as in
 * `color-mix(in srgb, var(--fg) 3%, var(--bg-soft))`: the same loop.
 */
export function mentionsVar(value: unknown, cssVar: string | undefined): boolean {
  if (typeof value !== 'string' || !cssVar) return false;
  for (const m of value.matchAll(/var\(\s*(--[\w-]+)/g)) if (m[1] === cssVar) return true;
  return false;
}
