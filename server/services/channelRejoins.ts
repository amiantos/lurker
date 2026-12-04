// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Plan the JOINs for auto-rejoin on (re)registration. A tight loop of single
// JOINs trips Libera's per-connection flood limit ("Closing Link: ... (Excess
// Flood)"), so channels coalesce into comma-separated JOIN lines chunked well
// under the 512-byte cap. Keyed and keyless channels go in SEPARATE lines:
// keyed lines carry a positional key list (JOIN #a,#b k_a,k_b), so keeping each
// keyed line all-keyed means every key lines up 1:1 with its channel — no
// cross-type alignment to get wrong. Pure + export-only so it's unit-testable
// without a socket; the caller maps each op to client.join(channels, keys).
export function planChannelRejoins(
  channels: Array<{ name: string; key: string | null }>,
): Array<{ channels: string; keys?: string }> {
  const MAX = 400;
  const ops: Array<{ channels: string; keys?: string }> = [];

  // Keyed channels: batch with an aligned key list. Budget both the channel and
  // key lists plus the single space that joins them on the wire.
  let names: string[] = [];
  let keys: string[] = [];
  let namesLen = 0;
  let keysLen = 0;
  const flushKeyed = () => {
    if (names.length > 0) ops.push({ channels: names.join(','), keys: keys.join(',') });
    names = [];
    keys = [];
    namesLen = 0;
    keysLen = 0;
  };
  for (const c of channels) {
    if (!c.key) continue;
    const addName = names.length === 0 ? c.name.length : c.name.length + 1;
    const addKey = keys.length === 0 ? c.key.length : c.key.length + 1;
    if (namesLen + addName + 1 + keysLen + addKey > MAX && names.length > 0) flushKeyed();
    names.push(c.name);
    keys.push(c.key);
    namesLen += names.length === 1 ? c.name.length : c.name.length + 1;
    keysLen += keys.length === 1 ? c.key.length : c.key.length + 1;
  }
  flushKeyed();

  // Keyless channels: names only.
  let chunk: string[] = [];
  let len = 0;
  const flush = () => {
    if (chunk.length > 0) ops.push({ channels: chunk.join(',') });
    chunk = [];
    len = 0;
  };
  for (const c of channels) {
    if (c.key) continue;
    const add = chunk.length === 0 ? c.name.length : c.name.length + 1;
    if (len + add > MAX && chunk.length > 0) flush();
    chunk.push(c.name);
    len += add;
  }
  flush();

  return ops;
}
