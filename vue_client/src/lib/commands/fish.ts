// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The FiSH commands (#1607): `/setkey`, `/delkey`, `/showkey`, `/keyx`, as
// FiSH's users know them from mIRC, HexChat and irssi. Pure so it unit-tests
// outside the Vue SFC, like the other command helpers.

export type FishAction = 'setkey' | 'delkey' | 'showkey' | 'keyx';

export type FishCommand =
  | { ok: true; action: FishAction; target: string; key?: string }
  | { ok: false; usage: string };

const USAGE: Record<FishAction, string> = {
  setkey: 'usage: /setkey [#chan|nick] <key> (ecb:<key> for the older mode)',
  delkey: 'usage: /delkey [#chan|nick]',
  showkey: 'usage: /showkey [#chan|nick]',
  keyx: 'usage: /keyx [nick]',
};

/**
 * `argLine` for one of the four commands, typed in the buffer `here` (null
 * when that is not a channel or a DM, so a name has to be given).
 *
 * `/setkey` takes the key last and a name before it: `/setkey secret` is this
 * buffer's, `/setkey #chan secret` that channel's. A key has no spaces, as in
 * every FiSH client, which is what lets one or two words be told apart.
 */
export function parseFishCommand(
  action: FishAction,
  argLine: string,
  here: string | null,
): FishCommand {
  const words = argLine.trim().split(/\s+/).filter(Boolean);
  const usage = { ok: false as const, usage: USAGE[action] };
  if (action === 'setkey') {
    if (words.length === 1 && here) return { ok: true, action, target: here, key: words[0]! };
    if (words.length === 2) return { ok: true, action, target: words[0]!, key: words[1]! };
    return usage;
  }
  if (words.length > 1) return usage;
  const target = words[0] ?? here;
  return target ? { ok: true, action, target } : usage;
}

/**
 * A typed line as input history and the synced draft keep it. Both are stored
 * on the server and sent to every device, and a key has no business there:
 * `/setkey` is kept without it.
 */
export function withoutFishKey(line: string): string {
  const m = /^(\/setkey)\s+(.*)$/is.exec(line);
  if (!m) return line;
  const words = m[2]!.trim().split(/\s+/).filter(Boolean);
  // Two words are a name and a key. Any other count and there is no telling
  // which is the key: none is kept.
  return words.length === 2 ? `${m[1]} ${words[0]} ` : `${m[1]} `;
}
