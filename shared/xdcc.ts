// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The XDCC queue's vocabulary (#1085), shared by server and client.

/** A guard against a typo like `/xdcc addl bot 1 100000`, not a quota. */
export const XDCC_MAX_PACKS = 500;

/** iroffer's trigger syntax. `#` is the XDCC pack sigil, not a channel. */
export function xdccTrigger(pack: number): string {
  return `XDCC SEND #${pack}`;
}

/** A queued pack's name until the bot's offer brings the real one. */
export function xdccPlaceholderName(pack: number): string {
  return `XDCC #${pack}`;
}

export function isXdccPlaceholder(name: string, pack: number | null | undefined): boolean {
  return pack != null && name === xdccPlaceholderName(pack);
}

/** `#31`, `#29–#32` for a run of three or more, else `#29, #31 and #35`. */
export function describePacks(packs: readonly number[]): string {
  const run = packs.length >= 3 && packs.every((p, i) => i === 0 || p === packs[i - 1] + 1);
  if (run) return `#${packs[0]}–#${packs[packs.length - 1]}`;
  const names = packs.map((p) => `#${p}`);
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** An iroffer-style refusal: the request fails on it instead of waiting. */
export function isXdccRefusal(text: string): boolean {
  return /invalid pack|no such pack|denied|not allowed|must be (?:on|in) |queue (?:of size \d+ )?is full|closing connection/i.test(
    text,
  );
}
