// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// irc-framework's ping timeout, made to PING and wait one reply window before
// it QUITs (#1074). libuv runs expired timers before it polls sockets, so after
// a long synchronous stall the timeout fires with the server's lines still unread.
// A setImmediate deferral can also run before the read, and a lateness test
// alone misses a stall that ends just after the deadline.
//
// A window whose own timer fired late was stalled through too, so it probes
// again, up to MAX_PROBES so a dead server on a stalling loop still closes.
//
// irc-framework calls startPingTimeoutTimer and resetPingTimeoutTimer through
// the instance, so own properties replace both. Timers go through
// client.connection.setTimeout so a closing connection clears them.

import { performance } from 'node:perf_hooks';
import type { Client as IrcClient } from 'irc-framework';

/** How late a probe window's timer must fire to count as stalled through: well past scheduler jitter. */
export const STALL_LATE_MS = 500;
/** Probes per silence, the first included. */
export const MAX_PROBES = 3;
export const STALL_PROBE_TOKEN = 'lurker-stall-probe';

export interface StallAwarePingOptions {
  /** How long a probe PING has to get a line back. Read per probe. */
  probeMs(): number;
  /** `lateMs`: how far past its deadline the timer fired. */
  onProbe?(lateMs: number): void;
  /** A line arrived while a probe was out. */
  onAlive?(): void;
}

// Library internals; the typings shim covers only the public surface.
interface PingInternals {
  options: { ping_timeout: number };
  connection: {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(timer: unknown): void;
    end(data: string, hadError: boolean): void;
  };
  rawString(...args: string[]): string;
  ping(message?: string): void;
  startPingTimeoutTimer(): void;
  resetPingTimeoutTimer(): void;
}

export function installStallAwarePingTimeout(
  ircClient: IrcClient,
  opts: StallAwarePingOptions,
): void {
  const client = ircClient as unknown as PingInternals;
  client.startPingTimeoutTimer = function startPingTimeoutTimer() {
    const timeoutMs = client.options.ping_timeout * 1000;
    if (!(timeoutMs > 0)) return;
    let timer: unknown = null;
    let deadline = 0;
    let probes = 0;

    const arm = (ms: number) => {
      client.connection.clearTimeout(timer);
      deadline = performance.now() + ms;
      timer = client.connection.setTimeout(fire, ms);
    };

    function fire() {
      const lateMs = Math.max(0, Math.round(performance.now() - deadline));
      if (probes === 0 || (probes < MAX_PROBES && lateMs >= STALL_LATE_MS)) {
        probes++;
        opts.onProbe?.(lateMs);
        try {
          client.ping(STALL_PROBE_TOKEN);
        } catch (_) {
          /* a failed write closes one window later */
        }
        arm(opts.probeMs());
        return;
      }
      // Matches the library's own timeout (client.js startPingTimeoutTimer).
      const seconds = String(client.options.ping_timeout);
      (client as unknown as IrcClient).emit('ping timeout');
      client.connection.end(client.rawString('QUIT', `Ping timeout (${seconds} seconds)`), true);
    }

    client.resetPingTimeoutTimer = () => {
      if (probes > 0) {
        probes = 0;
        opts.onAlive?.();
      }
      arm(timeoutMs);
    };
    client.resetPingTimeoutTimer();
  };
}
