// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Node edition: a cell registers itself with the orchestrator (control plane).
// Registration is an idempotent upsert, so repeating it is also the heartbeat.

import { isNodeMode } from '../utils/edition.js';
import { APP_VERSION, USER_AGENT } from '../utils/userAgent.js';
import { countUsers } from '../db/users.js';
import * as systemLog from './systemLog.js';

interface OrchestratorConfig {
  /** Base URL of the control plane, e.g. http://orchestrator:8020. */
  url: string;
  /** This cell's stable name in the fleet. */
  name: string;
  /** Where the orchestrator reaches this cell's /api/node API and proxies to it. */
  controlUrl: string;
  /** Soft cap on accounts this cell should hold. */
  capacity: number;
  /** Shared fleet secret; also authenticates the inbound node API. */
  secret: string;
}

const DEFAULT_CAPACITY = 500;
const DEFAULT_INTERVAL_MS = 30_000;

// Null when not a node or any required variable is missing.
export function readOrchestratorConfig(): OrchestratorConfig | null {
  if (!isNodeMode()) return null;
  const url = (process.env.LURKER_ORCHESTRATOR_URL || '').trim();
  const name = (process.env.LURKER_NODE_NAME || '').trim();
  const controlUrl = (process.env.LURKER_NODE_CONTROL_URL || '').trim();
  const secret = (process.env.LURKER_NODE_SECRET || '').trim();
  if (!url || !name || !controlUrl || !secret) return null;
  const capacityRaw = Number(process.env.LURKER_NODE_CAPACITY);
  const capacity = Number.isFinite(capacityRaw) && capacityRaw > 0 ? capacityRaw : DEFAULT_CAPACITY;
  return { url, name, controlUrl, capacity, secret };
}

export function buildRegistration(cfg: OrchestratorConfig): {
  name: string;
  control_url: string;
  capacity: number;
  version: string;
  user_count: number;
} {
  return {
    name: cfg.name,
    control_url: cfg.controlUrl,
    capacity: cfg.capacity,
    version: APP_VERSION,
    user_count: countUsers(),
  };
}

// Never throws; false on a non-2xx or a network error.
export async function reportToOrchestrator(cfg: OrchestratorConfig): Promise<boolean> {
  try {
    const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/_cp/cells/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.secret}`,
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify(buildRegistration(cfg)),
    });
    return res.ok;
  } catch {
    return false;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startOrchestratorClient(intervalMs = DEFAULT_INTERVAL_MS): void {
  // A double start must not leak timers or run concurrent heartbeats.
  stopOrchestratorClient();
  const cfg = readOrchestratorConfig();
  if (!cfg) return;
  const tick = async (): Promise<void> => {
    const ok = await reportToOrchestrator(cfg);
    if (!ok) {
      systemLog.log({
        scope: 'node',
        level: 'warn',
        text: `failed to report to orchestrator at ${cfg.url} (unreachable or non-2xx) — will retry`,
      });
    }
  };
  void tick();
  timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  systemLog.log({
    scope: 'node',
    text: `reporting to orchestrator at ${cfg.url} as "${cfg.name}"`,
  });
}

export function stopOrchestratorClient(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
