// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import type { IncomingMessage } from 'node:http';
import {
  createUpgradeRefusalLog,
  originRefusal,
  versionRefusal,
  SESSION_REFUSAL,
  REFUSAL_QUIET_MS,
  REFUSAL_MAX_DISTINCT,
} from './upgradeRefusalLog.js';
import { MIN_PROTOCOL_VERSION } from '../protocol.js';

function upgrade(headers: Record<string, string | string[]>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function harness() {
  const lines: string[] = [];
  let clock = 1_000_000;
  const log = createUpgradeRefusalLog(
    (line) => lines.push(line),
    () => clock,
  );
  return {
    log,
    lines,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('originRefusal', () => {
  it('names the three values the check compared, and CORS_ORIGIN', () => {
    const line = originRefusal(
      upgrade({
        origin: 'https://chat.example.com',
        host: '127.0.0.1:8015',
        'x-forwarded-host': 'internal.lan',
      }),
    );
    expect(line).toContain('Origin "https://chat.example.com"');
    expect(line).toContain('Host "127.0.0.1:8015"');
    expect(line).toContain('X-Forwarded-Host "internal.lan"');
    expect(line).toContain('CORS_ORIGIN');
  });

  it('says so when the proxy sent no X-Forwarded-Host', () => {
    const line = originRefusal(
      upgrade({ origin: 'https://chat.example.com', host: 'lurker:8015' }),
    );
    expect(line).toContain('X-Forwarded-Host (not sent)');
  });

  it('cuts a header the sender made long, and keeps it on one line', () => {
    const line = originRefusal(
      upgrade({ origin: `https://${'a'.repeat(5000)}\n.example`, host: 'h' }),
    );
    expect(line.length).toBeLessThan(1000);
    expect(line).not.toContain('\n');
  });
});

describe('versionRefusal', () => {
  it('names both versions', () => {
    expect(versionRefusal(1)).toBe(
      `client speaks protocol 1, this server needs ${MIN_PROTOCOL_VERSION} or newer`,
    );
  });
});

describe('createUpgradeRefusalLog', () => {
  it('logs a refusal with its status', () => {
    const { log, lines } = harness();
    log(401, SESSION_REFUSAL);
    expect(lines).toEqual(['[wsHub] /ws upgrade refused (401): no valid session']);
  });

  it('logs a retried refusal once per quiet window', () => {
    const { log, lines, advance } = harness();
    for (let i = 0; i < 50; i++) {
      log(403, 'same');
      advance(1000);
    }
    expect(lines).toHaveLength(1);
    advance(REFUSAL_QUIET_MS);
    log(403, 'same');
    expect(lines).toHaveLength(2);
  });

  it('logs a different refusal inside the window', () => {
    const { log, lines } = harness();
    log(403, 'one');
    log(403, 'two');
    log(401, 'one');
    expect(lines).toHaveLength(3);
  });

  it('bounds the distinct refusals a window lists, and says once that it did', () => {
    const { log, lines, advance } = harness();
    for (let i = 0; i < REFUSAL_MAX_DISTINCT + 500; i++) log(403, `origin ${i}`);
    expect(lines).toHaveLength(REFUSAL_MAX_DISTINCT + 1);
    expect(lines.at(-1)).toContain('the rest are not listed');
    // The window passes: it lists again.
    advance(REFUSAL_QUIET_MS);
    log(403, 'later');
    expect(lines.at(-1)).toBe('[wsHub] /ws upgrade refused (403): later');
  });
});
