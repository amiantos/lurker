// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The FiSH commands (#1607): `/setkey`, `/delkey`, `/showkey`, `/keyx`.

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
 * `here` is the current buffer, null when it is not a channel or a DM.
 * A key has no spaces, as in every FiSH client, so `/setkey` tells a lone key
 * from a name and a key by the word count.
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
 * Input history and the synced draft are stored on the server and sent to
 * every device, so `/setkey` is kept without its key.
 */
export function withoutFishKey(line: string): string {
  const m = /^(\/setkey)\s+(.*)$/is.exec(line);
  if (!m) return line;
  const words = m[2]!.trim().split(/\s+/).filter(Boolean);
  // Two words are a name and a key. With any other count the key cannot be
  // told apart, so no word is kept.
  return words.length === 2 ? `${m[1]} ${words[0]} ` : `${m[1]} `;
}
