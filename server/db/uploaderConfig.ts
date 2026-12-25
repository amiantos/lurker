// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Configured uploaders (#510): a named upload driver instance. Secret fields go
// into `secrets_enc`, encrypted unless self-hosted without LURKER_SECRET_KEY,
// and never reach a client.
// db/uploaderConfigSeed.ts runs during db/index.ts evaluation and cannot import
// this module (import cycle).

import db from './index.js';
import { encryptSecret, decryptSecret } from '../utils/secretCrypto.js';
import { getDriver, splitConfigBySchema } from '../services/uploadProviders/index.js';

export interface UploaderConfigRow {
  id: number;
  scope: 'instance' | 'user';
  owner_user_id: number | null;
  driver: string;
  label: string;
  config_json: string;
  secrets_enc: string | null;
  enabled: number;
  offered_to_users: number;
  locked: number;
  is_default: number;
  created_at: string;
  updated_at: string;
}

/** Client-safe: carries no config values or secrets. */
export interface UploaderConfigSummary {
  id: number;
  driver: string;
  label: string;
}

/**
 * Projection for a row's editor (its owner, or an admin on an instance row).
 * `secretsSet` says which secret fields hold a value; the values stay on the server.
 * Routes refuse to detail a `locked` row: the operator's endpoint is not the tenant's business.
 */
export interface UploaderConfigDetail extends UploaderConfigSummary {
  scope: 'instance' | 'user';
  config: Record<string, string>;
  secretsSet: Record<string, boolean>;
  enabled: boolean;
  offeredToUsers: boolean;
  locked: boolean;
  isDefault: boolean;
}

/** Returns null when there are no secrets, so the column stays NULL. */
export function encodeSecrets(secrets: Record<string, string>): string | null {
  if (!secrets || Object.keys(secrets).length === 0) return null;
  return encryptSecret(JSON.stringify(secrets));
}

/** An undecryptable envelope (e.g. LURKER_SECRET_KEY rotated without a re-wrap)
 *  yields no secrets instead of throwing, so the caller reports an unconfigured
 *  uploader and no ciphertext reaches a driver. */
export function decodeSecrets(enc: string | null): Record<string, string> {
  if (!enc) return {};
  try {
    const json = decryptSecret(enc);
    if (!json) return {};
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function parseConfigJson(configJson: string): Record<string, string> {
  try {
    const parsed = JSON.parse(configJson || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function getUploaderConfig(id: number): UploaderConfigRow | null {
  return (
    (db.prepare('SELECT * FROM uploader_config WHERE id = ?').get(id) as
      | UploaderConfigRow
      | undefined) ?? null
  );
}

export function listInstanceUploaders(): UploaderConfigRow[] {
  return db
    .prepare(`SELECT * FROM uploader_config WHERE scope = 'instance' ORDER BY id`)
    .all() as UploaderConfigRow[];
}

export function listUserUploaders(userId: number): UploaderConfigRow[] {
  return db
    .prepare(`SELECT * FROM uploader_config WHERE scope = 'user' AND owner_user_id = ? ORDER BY id`)
    .all(userId) as UploaderConfigRow[];
}

/**
 * At most one row, by a unique partial index. `enabled = 1` is required here:
 * resolveUploader reaches the default without isAllowed(), so a disabled default
 * would otherwise keep serving every account that has not chosen an uploader.
 */
export function getInstanceDefault(): UploaderConfigRow | null {
  return (
    (db
      .prepare(
        `SELECT * FROM uploader_config WHERE scope = 'instance' AND is_default = 1 AND enabled = 1`,
      )
      .get() as UploaderConfigRow | undefined) ?? null
  );
}

/** The flat object a driver's upload() expects, secrets included. Server-side only. */
export function resolvedConfig(row: UploaderConfigRow): Record<string, string> {
  return { ...parseConfigJson(row.config_json), ...decodeSecrets(row.secrets_enc) };
}

export function toSummary(row: UploaderConfigRow): UploaderConfigSummary {
  return { id: row.id, driver: row.driver, label: row.label };
}

/** A row whose driver is unknown projects no config fields. */
export function toDetail(row: UploaderConfigRow): UploaderConfigDetail {
  const drv = getDriver(row.driver);
  const stored = parseConfigJson(row.config_json);
  const secrets = decodeSecrets(row.secrets_enc);
  const config: Record<string, string> = {};
  const secretsSet: Record<string, boolean> = {};
  for (const field of drv?.configSchema ?? []) {
    // The schema is the allowlist: a secret yields only a boolean, and a stale
    // key left in config_json is dropped.
    if (field.type === 'secret') secretsSet[field.key] = Boolean(secrets[field.key]);
    else config[field.key] = stored[field.key] ?? '';
  }
  return {
    ...toSummary(row),
    scope: row.scope,
    config,
    secretsSet,
    enabled: row.enabled === 1,
    offeredToUsers: row.offered_to_users === 1,
    locked: row.locked === 1,
    isDefault: row.is_default === 1,
  };
}

export interface CreateUploaderConfigParams {
  scope: 'instance' | 'user';
  ownerUserId?: number | null;
  driver: string;
  label?: string;
  // Flat config, secrets included.
  values?: Record<string, string>;
  enabled?: boolean;
  offeredToUsers?: boolean;
  locked?: boolean;
  isDefault?: boolean;
}

const insertStmt = db.prepare(`
  INSERT INTO uploader_config
    (scope, owner_user_id, driver, label, config_json, secrets_enc,
     enabled, offered_to_users, locked, is_default)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

export function createUploaderConfig(p: CreateUploaderConfigParams): number {
  const drv = getDriver(p.driver);
  if (!drv) throw new Error(`unknown upload driver: ${p.driver}`);
  // The resolver's allowed-set can never match a user-scoped row with no owner.
  if (p.scope === 'user' && p.ownerUserId == null) {
    throw new Error('a user-scoped uploader requires ownerUserId');
  }
  const { config, secrets } = splitConfigBySchema(drv, p.values ?? {});
  const info = insertStmt.run(
    p.scope,
    p.scope === 'user' ? (p.ownerUserId ?? null) : null,
    p.driver,
    p.label ?? drv.label,
    JSON.stringify(config),
    encodeSecrets(secrets),
    p.enabled === false ? 0 : 1,
    p.offeredToUsers ? 1 : 0,
    p.locked ? 1 : 0,
    p.isDefault ? 1 : 0,
  );
  return Number(info.lastInsertRowid);
}

export interface UpdateUploaderConfigParams {
  label?: string;
  // Partial flat config: an absent key is left alone.
  values?: Record<string, string>;
  enabled?: boolean;
  offeredToUsers?: boolean;
}

/**
 * Returns false when the row is gone. A client never receives a secret, so an
 * omitted or empty secret field means "keep what is stored", never "clear it".
 * A non-secret field is written when present (empty string clears).
 */
export function updateUploaderConfig(id: number, p: UpdateUploaderConfigParams): boolean {
  const row = getUploaderConfig(id);
  if (!row) return false;
  const drv = getDriver(row.driver);
  if (!drv) throw new Error(`unknown upload driver: ${row.driver}`);

  const { config, secrets } = splitConfigBySchema(drv, p.values ?? {});
  const mergedConfig = { ...parseConfigJson(row.config_json), ...config };
  const mergedSecrets = { ...decodeSecrets(row.secrets_enc) };
  for (const [k, v] of Object.entries(secrets)) {
    if (v !== '') mergedSecrets[k] = v;
  }

  db.prepare(
    `UPDATE uploader_config
        SET label = ?, config_json = ?, secrets_enc = ?, enabled = ?, offered_to_users = ?,
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(
    p.label ?? row.label,
    JSON.stringify(mergedConfig),
    encodeSecrets(mergedSecrets),
    p.enabled === undefined ? row.enabled : p.enabled ? 1 : 0,
    p.offeredToUsers === undefined ? row.offered_to_users : p.offeredToUsers ? 1 : 0,
    id,
  );
  return true;
}

/**
 * Clears the incumbent first: `idx_uploader_config_one_default` is a unique
 * partial index. Returns false if the row is missing or user-scoped (a user's
 * default is their `uploads.uploader_id` setting).
 */
export function setInstanceDefault(id: number): boolean {
  const row = getUploaderConfig(id);
  if (!row || row.scope !== 'instance') return false;
  db.transaction(() => {
    db.prepare(
      `UPDATE uploader_config SET is_default = 0, updated_at = datetime('now')
        WHERE scope = 'instance' AND is_default = 1 AND id != ?`,
    ).run(id);
    db.prepare(
      `UPDATE uploader_config SET is_default = 1, updated_at = datetime('now') WHERE id = ?`,
    ).run(id);
  })();
  return true;
}

export function deleteUploaderConfig(id: number): boolean {
  const info = db.prepare('DELETE FROM uploader_config WHERE id = ?').run(id);
  return info.changes > 0;
}

/**
 * The hosted cell's locked instance uploader, or null off a hosted cell. The
 * control plane can delete the uploads it produced (control-plane #55). Rows
 * older than the #537 rename say `hoarder`.
 */
export function getHostedUploaderId(): number | null {
  const r = db
    .prepare(
      `SELECT id FROM uploader_config
        WHERE scope = 'instance' AND locked = 1 AND driver IN ('dropper', 'hoarder')
        LIMIT 1`,
    )
    .get() as { id: number } | undefined;
  return r ? r.id : null;
}
