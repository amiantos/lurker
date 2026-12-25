// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The effective cap is the smaller of the operator ceiling (env) and the user's
// setting, among those set. 0 or unset means unlimited at every layer. Every
// path that enforces or advertises a cap goes through effectiveRetentionLines.
// The ceiling is an env var, not a setting, so a tenant cannot raise it.

import { getUserSettings } from '../db/settings.js';
import { getBufferRetentionOverride } from '../db/bufferRetention.js';
import { defaultsAsObject } from './settingsRegistry.js';
import * as systemLog from './systemLog.js';

// Warn once per process per var, not per sweep tick.
const warnedBadCeiling = new Set<string>();

/**
 * Accepts only a bare decimal integer; 0 means no ceiling. Anything else
 * resolves to no ceiling with a warning: a typo coerced to a small number
 * would delete history that cannot be restored.
 */
function parseCeilingEnv(
  name: string,
  unit: string,
  example: string,
  max: number,
  overflow: 'clamp' | 'reject',
  consequence: string,
  minNonzero = 0,
): number | null {
  const raw = (process.env[name] || '').trim();
  if (!raw) return null;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(value)) {
    warnCeilingOnce(
      name,
      `${name}="${raw}" is not a whole number of ${unit}; ignoring it. ${consequence} ` +
        `Use a bare integer, e.g. ${example}.`,
    );
    return null;
  }
  // An oversized hours value makes new Date() throw in the sweeper, which
  // stops all retention, so it is rejected. An oversized lines value still
  // works as a ceiling, so it clamps rather than unbounding the instance.
  if (value > max) {
    if (overflow === 'reject') {
      warnCeilingOnce(
        name,
        `${name}="${raw}" exceeds the maximum of ${max} ${unit}; ignoring it. ${consequence} `,
      );
      return null;
    }
    warnCeilingOnce(name, `${name}="${raw}" exceeds the maximum of ${max} ${unit}; using ${max}.`);
    return max;
  }
  // A ceiling below the floor (a units mix-up) would delete every account's data.
  if (value !== 0 && value < minNonzero) {
    warnCeilingOnce(
      name,
      `${name}="${raw}" is below the minimum of ${minNonzero} ${unit}; ignoring it. ${consequence}`,
    );
    return null;
  }
  return value === 0 ? null : value;
}

function warnCeilingOnce(name: string, text: string): void {
  if (warnedBadCeiling.has(name)) return;
  warnedBadCeiling.add(name);
  console.warn(`[lurker] ${text}`);
  systemLog.log({ level: 'warn', scope: 'server', text });
}

/** Null when no ceiling is declared. */
export function declaredRetentionCeilingLines(): number | null {
  return parseCeilingEnv(
    'LURKER_MAX_RETENTION_LINES',
    'lines',
    'LURKER_MAX_RETENTION_LINES=100000',
    1_000_000_000,
    'clamp',
    'History is NOT bounded by an instance ceiling.',
  );
}

export type CeilingState = 'set' | 'none' | 'invalid';

/**
 * Tells apart the three cases a null ceiling covers: unset and explicit 0 are
 * 'none', set but unparseable is 'invalid'.
 */
export function ceilingState(name: string, resolved: number | null): CeilingState {
  if (resolved != null) return 'set';
  const raw = (process.env[name] || '').trim();
  if (raw === '') return 'none';
  // Any all-digit zero spelling ("0", "00") is the explicit no-ceiling form.
  return /^\d+$/.test(raw) && Number(raw) === 0 ? 'none' : 'invalid';
}

/** Null when no ceiling is declared. */
export function declaredEventRetentionCeilingHours(): number | null {
  return parseCeilingEnv(
    'LURKER_MAX_EVENT_RETENTION_HOURS',
    'hours',
    'LURKER_MAX_EVENT_RETENTION_HOURS=336',
    87_600,
    'reject',
    "The noise clock still runs at each user's own setting (default 168 hours); " +
      'only the operator ceiling is missing.',
  );
}

/** Null when no ceiling is declared. Overflow is rejected: no ceiling means
 *  less deletion, the safe direction for a whole-buffer delete. */
export function declaredClosedBufferCeilingDays(): number | null {
  return parseCeilingEnv(
    'LURKER_MAX_CLOSED_BUFFER_DAYS',
    'days',
    'LURKER_MAX_CLOSED_BUFFER_DAYS=90',
    36_500,
    'reject',
    "Closed buffers are collected only according to each user's own setting (default: never).",
    7,
  );
}

/** In days; 0 = never. A user's 0 under an operator ceiling resolves to the ceiling. */
export function effectiveClosedBufferDays(userId: number): number {
  const settings = { ...defaultsAsObject(), ...getUserSettings(userId) };
  return clampToCeiling(
    settings['data.retention.closed_buffer_days'],
    declaredClosedBufferCeilingDays(),
  );
}

/** The user's own global line cap with no ceiling applied; 0 = unlimited. */
export function userRetentionLines(userId: number): number {
  const settings = { ...defaultsAsObject(), ...getUserSettings(userId) };
  const n = Number(settings['data.retention.lines']);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * In lines; 0 = unlimited. The buffer's override wins over the user's global
 * and may sit above it; the result clamps to the operator ceiling. Pass
 * `preResolvedUserLines` (from userRetentionLines) on hot loops.
 */
export function effectiveRetentionLines(
  userId: number,
  bufferId?: number,
  preResolvedUserLines?: number,
): number {
  const globalLines = preResolvedUserLines ?? userRetentionLines(userId);
  const override = bufferId === undefined ? null : getBufferRetentionOverride(userId, bufferId);
  const chosen = override ?? globalLines;
  return clampToCeiling(chosen, declaredRetentionCeilingLines());
}

/**
 * In hours; 0 = off. Rows in EARLY_PRUNE_TYPES older than this are pruned
 * regardless of the line cap.
 */
export function effectiveEventRetentionHours(userId: number): number {
  const settings = { ...defaultsAsObject(), ...getUserSettings(userId) };
  return clampToCeiling(
    settings['data.retention.event_hours'],
    declaredEventRetentionCeilingHours(),
  );
}

function clampToCeiling(rawSetting: unknown, ceiling: number | null): number {
  const n = Number(rawSetting);
  const userValue = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  if (ceiling == null) return userValue;
  return userValue === 0 ? ceiling : Math.min(userValue, ceiling);
}
