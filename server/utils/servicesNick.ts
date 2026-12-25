// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Playback never replays the user's own lines to a services pseudo-user: they often hold
// credentials (`msg NickServ IDENTIFY <password>`).
export function isServicesNick(nick: string): boolean {
  const lower = nick.toLowerCase();
  // The short list covers non-*serv auth bots (QuakeNet Q, Undernet X/W). Over-matching only
  // withholds a user's own DMs from playback.
  return (
    /^[a-z]+serv$/.test(lower) ||
    lower === 'global' ||
    lower === 'services' ||
    lower === 'q' ||
    lower === 'x' ||
    lower === 'w'
  );
}
