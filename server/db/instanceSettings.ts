// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Instance-wide key/value settings, set by the admin and not scoped to any
// account (#510).

import db from './index.js';
import { isNodeMode } from '../utils/edition.js';
import { DEFAULT_UPLOAD_CEILING_MB } from '../../shared/settingsRegistry.js';
import { normalizeJitsiBase } from '../../shared/jitsi.js';

export function getInstanceSetting(key: string): string | null {
  const row = db.prepare('SELECT value FROM instance_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : null;
}

export function setInstanceSetting(key: string, value: string): void {
  db.prepare(
    `INSERT INTO instance_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

// Duplicated in db/uploaderConfigSeed.ts, which cannot import this module
// (import cycle). Keep the two in sync.
export const ALLOW_USER_DEFINED_KEY = 'uploads.allow_user_defined';

/** Unset: yes on self-host, no on hosted (tenants get the operator's default). */
export function allowUserDefinedUploaders(): boolean {
  const v = getInstanceSetting(ALLOW_USER_DEFINED_KEY);
  if (v === null) return !isNodeMode();
  return v === '1';
}

export function setAllowUserDefinedUploaders(allow: boolean): void {
  setInstanceSetting(ALLOW_USER_DEFINED_KEY, allow ? '1' : '0');
}

export const ALLOW_USER_DEFINED_NETWORKS_KEY = 'networks.allow_user_defined';

/**
 * May users connect to networks the admin has not listed (#298). Unset: yes on
 * both editions. A hosted customer is the admin of their own cell, so defaulting
 * to closed would lock them out.
 */
export function allowUserDefinedNetworks(): boolean {
  const v = getInstanceSetting(ALLOW_USER_DEFINED_NETWORKS_KEY);
  if (v === null) return true;
  return v === '1';
}

export function setAllowUserDefinedNetworks(allow: boolean): void {
  setInstanceSetting(ALLOW_USER_DEFINED_NETWORKS_KEY, allow ? '1' : '0');
}

export const PUSH_RELAY_ENABLED_KEY = 'push.relay_enabled';

/**
 * Admin opt-in to push.lurker.chat. Off when unset on both editions: until then
 * the apps must not contact the relay at all.
 */
export function pushRelayEnabled(): boolean {
  return getInstanceSetting(PUSH_RELAY_ENABLED_KEY) === '1';
}

export function setPushRelayEnabled(enabled: boolean): void {
  setInstanceSetting(PUSH_RELAY_ENABLED_KEY, enabled ? '1' : '0');
}

export const UPLOAD_CEILING_MB_KEY = 'uploads.max_upload_mb';

/**
 * Admin-set upload ceiling in MiB; null when unset or unparseable (#1131).
 * Self-host only: a hosted cell uses the operator's LURKER_NODE_UPLOAD_MAX_MB.
 */
export function storedUploadCeilingMb(): number | null {
  const v = getInstanceSetting(UPLOAD_CEILING_MB_KEY);
  if (v === null) return null;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function uploadCeilingMbStandalone(): number {
  return storedUploadCeilingMb() ?? DEFAULT_UPLOAD_CEILING_MB;
}

export function setUploadCeilingMb(mb: number): void {
  setInstanceSetting(UPLOAD_CEILING_MB_KEY, String(mb));
}

export const JITSI_URL_KEY = 'jitsi.url';

/**
 * Admin's Jitsi Meet server for /jitsi (#527); null means the public one. A
 * user's own chat.jitsi_url takes precedence.
 */
export function instanceJitsiUrl(): string | null {
  return normalizeJitsiBase(getInstanceSetting(JITSI_URL_KEY));
}

/** Null clears it. The caller has normalized the value. */
export function setInstanceJitsiUrl(url: string | null): void {
  setInstanceSetting(JITSI_URL_KEY, url ?? '');
}
