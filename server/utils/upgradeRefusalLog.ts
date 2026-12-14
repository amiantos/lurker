// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The console line for a /ws upgrade that was refused (#1682). An operator
// whose UI loads but never connects otherwise reads an empty log: the refusal
// goes to the browser, which shows it to nobody.
//
// Console only, not the system log: a refused upgrade has no user to put it
// under.

import type { IncomingMessage } from 'node:http';
import { MIN_PROTOCOL_VERSION } from '../protocol.js';

const SELF_HOSTING_URL = 'https://docs.lurker.chat/SELF_HOSTING#alternative-any-reverse-proxy';

// A header value as it goes in the line: quoted, so an empty or odd one is
// visible as such, and cut, since the sender chose its length.
function shown(value: string | string[] | undefined): string {
  if (value === undefined) return '(not sent)';
  const text = Array.isArray(value) ? value.join(', ') : value;
  return JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}…` : text);
}

// The origin check failed. The three values it compared are the whole
// diagnosis for a proxy that rewrites Host, so the line carries them. The
// advice is conditional on purpose: the same line is logged for the cross-site
// attempt the check exists to stop, and CORS_ORIGIN is the REST allowlist too.
export function originRefusal(req: IncomingMessage): string {
  const { origin, host } = req.headers;
  return (
    `Origin ${shown(origin)} matches neither Host ${shown(host)} nor ` +
    `X-Forwarded-Host ${shown(req.headers['x-forwarded-host'])}, and is not in CORS_ORIGIN. ` +
    `If that Origin is the address you load Lurker at, your reverse proxy is not forwarding ` +
    `the browser's Host: forward it (or send X-Forwarded-Host), or set CORS_ORIGIN to that ` +
    `address. ${SELF_HOSTING_URL} If it is another site, this refusal is the check working.`
  );
}

export function versionRefusal(clientVersion: number): string {
  return `client speaks protocol ${clientVersion}, this server needs ${MIN_PROTOCOL_VERSION} or newer`;
}

export const SESSION_REFUSAL = 'no valid session';

// How long one refusal stays quiet after it is logged, and how many distinct
// ones a window may log. The client retries forever, so the same line would
// otherwise repeat every 30 seconds per open tab; and the endpoint answers
// anyone, who can vary the Origin, so distinct lines need a bound of their own.
export const REFUSAL_QUIET_MS = 10 * 60_000;
export const REFUSAL_MAX_DISTINCT = 20;

export interface UpgradeRefusalLog {
  (status: number, reason: string): void;
}

export function createUpgradeRefusalLog(
  warn: (line: string) => void = console.warn,
  now: () => number = Date.now,
): UpgradeRefusalLog {
  // When each distinct refusal was last logged, oldest first.
  const logged = new Map<string, number>();
  let saidFull = false;
  return (status, reason) => {
    const at = now();
    for (const [key, when] of logged) {
      if (at - when < REFUSAL_QUIET_MS) break;
      logged.delete(key);
    }
    if (logged.size < REFUSAL_MAX_DISTINCT) saidFull = false;
    const key = `${status} ${reason}`;
    if (logged.has(key)) return;
    if (logged.size >= REFUSAL_MAX_DISTINCT) {
      if (!saidFull) {
        saidFull = true;
        warn(
          `[wsHub] /ws upgrade refused: over ${REFUSAL_MAX_DISTINCT} different refusals in ten minutes, the rest are not listed`,
        );
      }
      return;
    }
    logged.set(key, at);
    warn(`[wsHub] /ws upgrade refused (${status}): ${reason}`);
  };
}
