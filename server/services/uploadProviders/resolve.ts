// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Resolves which configured uploader an upload uses:
//   requested (must be allowed) ?? user default (if allowed) ?? instance default

import { getUserSettings } from '../../db/settings.js';
import {
  getUploaderConfig,
  getInstanceDefault,
  listUserUploaders,
  listInstanceUploaders,
  resolvedConfig,
  type UploaderConfigRow,
} from '../../db/uploaderConfig.js';
import { getDriver, type UploadDriver } from './index.js';

// Policy metadata lives in config_json as `policy.<key>` strings. Seeded onto the
// hosted locked uploader (db/uploaderConfigSeed.ts); absent on self-host rows.
const POLICY_PREFIX = 'policy.';

export interface UploaderPolicy {
  // true: upload a separate thumb object and store thumbnail_url.
  // false: keep the inline BLOB thumbnail.
  hostsThumbnails: boolean;
  // true rejects SVG (hosted); false passes it through (self-host).
  rasterOnly: boolean;
  // undefined falls back to the user's settings.
  maxMb?: number;
  maxDim?: number;
  quality?: number;
}

export interface ResolvedUploader {
  configId: number;
  driverId: string;
  driver: UploadDriver;
  // Schema keys and decrypted secrets; policy stripped.
  driverConfig: Record<string, string>;
  policy: UploaderPolicy;
}

export class UploaderUnavailableError extends Error {
  code = 'UPLOADER_UNAVAILABLE';
  constructor(message = 'no usable uploader is configured for this account') {
    super(message);
  }
}

export class UploaderNotConfiguredError extends Error {
  code = 'UPLOADER_NOT_CONFIGURED';
  constructor(message = 'uploads are not configured on this server') {
    super(message);
  }
}

export interface ResolveInput {
  userId: number;
  isAdmin?: boolean;
  // Client-supplied per-upload override.
  requestedId?: number | null;
}

function isAllowed(row: UploaderConfigRow, userId: number, isAdmin: boolean): boolean {
  if (!row.enabled) return false;
  if (row.scope === 'user') return row.owner_user_id === userId;
  return row.offered_to_users === 1 || isAdmin;
}

/**
 * The settings picker lists exactly this, so the UI never offers an uploader
 * `resolveUploader` would reject.
 */
export function listAllowedUploaders(userId: number, isAdmin = false): UploaderConfigRow[] {
  const rows = [...listUserUploaders(userId), ...listInstanceUploaders()];
  return rows.filter((r) => isAllowed(r, userId, isAdmin));
}

function splitPolicy(merged: Record<string, string>): {
  driverConfig: Record<string, string>;
  policy: UploaderPolicy;
} {
  const driverConfig: Record<string, string> = {};
  const raw: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged)) {
    if (k.startsWith(POLICY_PREFIX)) raw[k.slice(POLICY_PREFIX.length)] = String(v);
    else driverConfig[k] = String(v);
  }
  const num = (s: string | undefined): number | undefined => {
    if (s == null || s === '') return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    driverConfig,
    policy: {
      hostsThumbnails: raw.hostsThumbnails === '1' || raw.hostsThumbnails === 'true',
      rasterOnly: raw.rasterOnly === '1' || raw.rasterOnly === 'true',
      maxMb: num(raw.maxMb),
      maxDim: num(raw.maxDim),
      quality: num(raw.quality),
    },
  };
}

/** Hosted case where the operator has not configured uploads yet (503). */
function lockedButUnconfigured(
  row: UploaderConfigRow,
  driver: UploadDriver,
  driverConfig: Record<string, string>,
): boolean {
  if (row.locked !== 1) return false;
  return driver.configSchema.some((f) => f.required && !driverConfig[f.key]);
}

/**
 * Skips the allow-set checks: the delete path calls this after ownership was
 * checked on the history row. Null when the config row or its driver is gone.
 */
export function loadDriverForRef(
  configId: number,
): { driver: UploadDriver; driverConfig: Record<string, string>; policy: UploaderPolicy } | null {
  const row = getUploaderConfig(configId);
  if (!row) return null;
  const driver = getDriver(row.driver);
  if (!driver) return null;
  const { driverConfig, policy } = splitPolicy(resolvedConfig(row));
  return { driver, driverConfig, policy };
}

/**
 * The single deletability predicate, shared by the POST response, the GET list
 * and the DELETE gate. A row is deletable when this holds and it has a ref.
 */
export function deletableWith(driver: UploadDriver, driverConfig: Record<string, string>): boolean {
  return (
    driver.capabilities.supportsDelete &&
    typeof driver.delete === 'function' &&
    (driver.canDeleteWith ? driver.canDeleteWith(driverConfig) : true)
  );
}

export function resolveUploader(input: ResolveInput): ResolvedUploader {
  const { userId, isAdmin = false, requestedId = null } = input;

  let chosen: UploaderConfigRow | null = null;

  if (requestedId != null) {
    const r = getUploaderConfig(requestedId);
    // An unusable explicit choice is an error, never a silent reroute to another
    // backend.
    if (!r || !isAllowed(r, userId, isAdmin)) throw new UploaderUnavailableError();
    chosen = r;
  } else {
    // `uploads.uploader_id` is an id into a table, so not a settingsRegistry key.
    // A saved uploader that is no longer usable falls back to the instance default.
    const savedId = getUserSettings(userId)['uploads.uploader_id'];
    if (typeof savedId === 'number') {
      const r = getUploaderConfig(savedId);
      if (r && isAllowed(r, userId, isAdmin)) chosen = r;
    }
    if (!chosen) chosen = getInstanceDefault();
  }

  if (!chosen) throw new UploaderUnavailableError();

  const driver = getDriver(chosen.driver);
  if (!driver) throw new UploaderUnavailableError(`unknown upload driver: ${chosen.driver}`);

  const { driverConfig, policy } = splitPolicy(resolvedConfig(chosen));
  if (lockedButUnconfigured(chosen, driver, driverConfig)) throw new UploaderNotConfiguredError();

  return {
    configId: chosen.id,
    driverId: chosen.driver,
    driver,
    driverConfig,
    policy,
  };
}
