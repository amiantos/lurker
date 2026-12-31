// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A long event-loop stall, written to the system buffer. The console line
// (eventLoopMonitor.ts) is read by nobody on a hosted cell, and a stall this
// long drops IRC connections.
// A line for everyone: a hosted cell has no admin to send it to. So it says
// how long and nothing else. What the work was, and whose, stays on the
// console line, which carries the same moment.

import { envInt } from '../utils/envInt.js';
import * as systemLog from './systemLog.js';

/** Shorter stalls stay on the console: at the monitor's 500 ms they are daily. */
export function stallNoticeMs(): number {
  return envInt('LURKER_STALL_NOTICE_MS', 2000);
}

export function noteStall(ms: number): void {
  if (ms < stallNoticeMs()) return;
  systemLog.log({
    level: 'error',
    scope: 'server',
    text: `Server stalled for ${(ms / 1000).toFixed(1)}s (the server log says on what)`,
  });
}
