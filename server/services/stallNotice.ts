// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A long event-loop stall, written to each admin's system buffer. The console
// line (eventLoopMonitor.ts) is read by nobody on a hosted cell, and a stall
// this long drops IRC connections.
// Private to admins, never a line for everyone (a null userId): the context
// names the work and whose it was.

import { listUsers } from '../db/users.js';
import { envInt } from '../utils/envInt.js';
import * as systemLog from './systemLog.js';

/** Shorter stalls stay on the console: at the monitor's 500 ms they are daily. */
export function stallNoticeMs(): number {
  return envInt('LURKER_STALL_NOTICE_MS', 2000);
}

export function noteStallForAdmins(ms: number, context: string | null): void {
  if (ms < stallNoticeMs()) return;
  const text = `Event loop stalled ${(ms / 1000).toFixed(1)}s${context ? `; ${context}` : ''}`;
  for (const user of listUsers()) {
    if (user.role !== 'admin') continue;
    systemLog.log({ level: 'error', scope: 'server', userId: user.id, text });
  }
}
