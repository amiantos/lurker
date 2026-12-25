// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One JOIN per channel trips Libera's Excess Flood limit, so channels batch
// into comma-separated JOIN lines well under the 512-byte cap. Keyed and
// keyless channels go on separate lines so each key aligns 1:1 with its channel.
export function planChannelRejoins(
  channels: Array<{ name: string; key: string | null }>,
): Array<{ channels: string; keys?: string }> {
  const MAX = 400;
  const ops: Array<{ channels: string; keys?: string }> = [];

  // A keyed line's budget covers both lists plus the space between them.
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
