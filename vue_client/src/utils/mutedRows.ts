// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// "Hide Muted Channels" (#1034): a muted channel or DM leaves the sidebar until
// something highlights it. The sidebar and Alt+arrow share this rule, so the keyboard
// never steps into a hidden row.

export function hidesMutedRow(row: {
  hideMuted: boolean;
  muted: boolean;
  highlighted: number;
  active: boolean;
  // Pinned, or under FRIENDS / FAVORITES.
  kept: boolean;
}): boolean {
  if (!row.hideMuted || !row.muted) return false;
  return row.highlighted === 0 && !row.active && !row.kept;
}
