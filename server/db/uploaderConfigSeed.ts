// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Seeds and reconciles `uploader_config` rows (#510).
// Takes `db` as a parameter: it runs during db/index.ts evaluation, before the
// default export is assigned, so it cannot import db/index.js or db/uploaderConfig.ts.

import type Database from 'better-sqlite3';
import { isNodeMode } from '../utils/edition.js';
import { encryptSecret } from '../utils/secretCrypto.js';
import { nodeUploadSecrets, nodeUploadLimits } from '../services/uploadProviders/nodeUpload.js';

// Must match instanceSettings.ALLOW_USER_DEFINED_KEY, which cannot be imported here.
const ALLOW_USER_DEFINED_KEY = 'uploads.allow_user_defined';

/**
 * Instance uploaders recreated on every boot, so the admin route refuses to
 * delete them; deleting `local` would also strand its files on disk.
 * Not the driver's `creatable` capability: `catbox` is both a built-in and
 * user-instantiable.
 */
export const BUILT_IN_INSTANCE_DRIVERS: readonly string[] = Object.freeze([
  'x0',
  'catbox',
  'local',
]);

function encodeSecrets(secrets: Record<string, string>): string | null {
  const keys = Object.keys(secrets).filter((k) => secrets[k]);
  if (keys.length === 0) return null;
  const compact: Record<string, string> = {};
  for (const k of keys) compact[k] = secrets[k];
  return encryptSecret(JSON.stringify(compact));
}

interface InsertRow {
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
}

function insertRow(db: Database.Database, row: InsertRow): number {
  const info = db
    .prepare(
      `INSERT INTO uploader_config
         (scope, owner_user_id, driver, label, config_json, secrets_enc,
          enabled, offered_to_users, locked, is_default)
       VALUES (@scope, @owner_user_id, @driver, @label, @config_json, @secrets_enc,
          @enabled, @offered_to_users, @locked, @is_default)`,
    )
    .run(row);
  return Number(info.lastInsertRowid);
}

function findInstanceRowByDriver(db: Database.Database, driver: string): number | null {
  const r = db
    .prepare(`SELECT id FROM uploader_config WHERE scope = 'instance' AND driver = ? LIMIT 1`)
    .get(driver) as { id: number } | undefined;
  return r ? r.id : null;
}

function ensureInstanceRow(
  db: Database.Database,
  opts: { driver: string; label: string; offered: boolean; isDefault: boolean },
): number {
  const existing = findInstanceRowByDriver(db, opts.driver);
  if (existing != null) return existing;
  return insertRow(db, {
    scope: 'instance',
    owner_user_id: null,
    driver: opts.driver,
    label: opts.label,
    config_json: '{}',
    secrets_enc: null,
    enabled: 1,
    offered_to_users: opts.offered ? 1 : 0,
    locked: 0,
    is_default: opts.isDefault ? 1 : 0,
  });
}

function setInstanceSettingIfAbsent(db: Database.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO instance_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`,
  ).run(key, value);
}

function hasInstanceDefault(db: Database.Database): boolean {
  return !!db
    .prepare(`SELECT 1 FROM uploader_config WHERE scope = 'instance' AND is_default = 1 LIMIT 1`)
    .get();
}

/**
 * Additive: an existing row is never changed. x0 becomes the default only when
 * no instance default exists, so the one-default unique index is never hit.
 */
function ensureSelfHostInstanceRows(db: Database.Database): void {
  const defaultExists = hasInstanceDefault(db);
  ensureInstanceRow(db, {
    driver: 'x0',
    label: 'x0.at',
    offered: true,
    isDefault: !defaultExists,
  });
  ensureInstanceRow(db, {
    driver: 'catbox',
    label: 'catbox.moe',
    offered: true,
    isDefault: false,
  });
  ensureInstanceRow(db, {
    driver: 'local',
    label: 'Local disk',
    offered: true,
    isDefault: false,
  });
  setInstanceSettingIfAbsent(db, ALLOW_USER_DEFINED_KEY, '1');
}

function getUserSettingsRaw(db: Database.Database, userId: number): Record<string, unknown> {
  const rows = db
    .prepare('SELECT key, value FROM user_settings WHERE user_id = ?')
    .all(userId) as Array<{ key: string; value: string }>;
  const out: Record<string, unknown> = {};
  for (const r of rows) {
    try {
      out[r.key] = JSON.parse(r.value);
    } catch {
      // skip malformed rows
    }
  }
  return out;
}

function setUserSettingRaw(
  db: Database.Database,
  userId: number,
  key: string,
  value: unknown,
): void {
  db.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(userId, key, JSON.stringify(value));
}

// Pipeline policy rides in config_json under `policy.*`, apart from the driver's own fields.
function hostedConfigFromEnv(): { config_json: string; secrets_enc: string | null } {
  const { url, api_key } = nodeUploadSecrets();
  const limits = nodeUploadLimits();
  const config: Record<string, string> = {
    url,
    'policy.hostsThumbnails': '1',
    'policy.rasterOnly': '1',
    'policy.maxMb': String(limits.maxMb),
    'policy.maxDim': String(limits.maxDim),
    'policy.quality': String(limits.quality),
  };
  return {
    config_json: JSON.stringify(config),
    secrets_enc: encodeSecrets({ api_key }),
  };
}

/**
 * Matches both ids: the driver was renamed `hoarder` → `dropper` (#537), and
 * missing an unmigrated row would insert a second locked default and fail the
 * one-default unique index on every boot.
 */
function findHostedRow(db: Database.Database): number | null {
  const r = db
    .prepare(
      `SELECT id FROM uploader_config
        WHERE scope = 'instance' AND locked = 1 AND driver IN ('dropper', 'hoarder')
        LIMIT 1`,
    )
    .get() as { id: number } | undefined;
  return r ? r.id : null;
}

export function seedUploaderConfig(db: Database.Database): void {
  const run = db.transaction(() => {
    if (isNodeMode()) {
      if (findHostedRow(db) == null) {
        const { config_json, secrets_enc } = hostedConfigFromEnv();
        insertRow(db, {
          scope: 'instance',
          owner_user_id: null,
          driver: 'dropper',
          label: 'Hosted uploader',
          config_json,
          secrets_enc,
          enabled: 1,
          offered_to_users: 1,
          locked: 1,
          is_default: 1,
        });
      }
      setInstanceSettingIfAbsent(db, ALLOW_USER_DEFINED_KEY, '0');
      return;
    }

    ensureSelfHostInstanceRows(db);
  });
  // .immediate(): a deferred BEGIN that reads first takes a snapshot Litestream's
  // sync can make un-upgradeable (SQLITE_BUSY_SNAPSHOT, #603, #748).
  run.immediate();
}

/**
 * Runs every boot so a built-in added later reaches an already-migrated DB
 * without a SCHEMA_VERSION bump, which is fragile: an interleaved boot can
 * bump the version without inserting the row. Self-host only.
 */
export function reconcileBuiltInUploaders(db: Database.Database): void {
  if (isNodeMode()) return;
  // .immediate(): reads before it writes (#603, #748).
  db.transaction(() => {
    ensureSelfHostInstanceRows(db);
  }).immediate();
}

// Per-user settings keys of the pre-#510 uploader.
const LEGACY_KEYS = [
  'uploads.provider',
  'uploads.catbox.userhash',
  'uploads.hoarder.url',
  'uploads.hoarder.api_key',
] as const;

const LEGACY_KEY_PLACEHOLDERS = LEGACY_KEYS.map(() => '?').join(',');

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function findUserRowByDriver(db: Database.Database, userId: number, driver: string): number | null {
  const r = db
    .prepare(
      `SELECT id FROM uploader_config
        WHERE scope = 'user' AND owner_user_id = ? AND driver = ? LIMIT 1`,
    )
    .get(userId, driver) as { id: number } | undefined;
  return r ? r.id : null;
}

/**
 * Refreshes an existing row: the settings keys were the only UI for these
 * credentials, so their value is at least as fresh as the row's.
 */
function upsertUserRow(
  db: Database.Database,
  userId: number,
  spec: {
    driver: string;
    label: string;
    config: Record<string, string>;
    secrets: Record<string, string>;
  },
): number {
  const existing = findUserRowByDriver(db, userId, spec.driver);
  if (existing != null) {
    db.prepare(
      `UPDATE uploader_config
          SET config_json = ?, secrets_enc = ?, enabled = 1, updated_at = datetime('now')
        WHERE id = ?`,
    ).run(JSON.stringify(spec.config), encodeSecrets(spec.secrets), existing);
    return existing;
  }
  return insertRow(db, {
    scope: 'user',
    owner_user_id: userId,
    driver: spec.driver,
    label: spec.label,
    config_json: JSON.stringify(spec.config),
    secrets_enc: encodeSecrets(spec.secrets),
    enabled: 1,
    offered_to_users: 0,
    locked: 0,
    is_default: 0,
  });
}

function migrateUserOffLegacyKeys(db: Database.Database, userId: number): void {
  const s = getUserSettingsRaw(db, userId);
  const provider = str(s['uploads.provider']);
  const userhash = str(s['uploads.catbox.userhash']);
  const hoarderUrl = str(s['uploads.hoarder.url']);
  const hoarderKey = str(s['uploads.hoarder.api_key']);

  // Materialize every credential regardless of the selected provider: the only
  // copy is about to be deleted.
  const catboxRowId = userhash
    ? upsertUserRow(db, userId, {
        driver: 'catbox',
        label: 'catbox.moe',
        config: {},
        secrets: { userhash },
      })
    : null;
  const hoarderRowId =
    hoarderUrl && hoarderKey
      ? upsertUserRow(db, userId, {
          // Label stays "Hoarder", the user's name for their instance; only the
          // driver id is `dropper` (#537).
          driver: 'dropper',
          label: 'Hoarder',
          config: { url: hoarderUrl },
          secrets: { api_key: hoarderKey },
        })
      : null;

  // The default follows uploads.provider: that, not uploads.uploader_id, was
  // what uploads honored.
  let targetId: number | null = null;
  switch (provider) {
    case 'catbox':
      targetId = catboxRowId ?? findInstanceRowByDriver(db, 'catbox');
      break;
    case 'hoarder':
      // Self-host has no instance hoarder row; incomplete credentials fall
      // through to x0 below, where those uploads already went.
      targetId = hoarderRowId;
      break;
    case 'x0':
    case 'local':
      targetId = findInstanceRowByDriver(db, provider);
      break;
    default:
      targetId = null;
  }

  if (targetId == null) {
    // No usable selection: keep an existing pointer, else the instance x0 row.
    if (typeof s['uploads.uploader_id'] === 'number') return;
    targetId = findInstanceRowByDriver(db, 'x0');
  }
  if (targetId != null) setUserSettingRaw(db, userId, 'uploads.uploader_id', targetId);
}

/**
 * Folds legacy `uploads.*` keys into uploader_config rows, then deletes them (#514).
 * Runs every boot, not behind SCHEMA_VERSION: it is a no-op once the keys are gone
 * and it heals an import of an older archive. Hosted never honored the keys; it only prunes.
 */
export function reconcileLegacyUploadSettings(db: Database.Database): void {
  const holders = db
    .prepare(`SELECT DISTINCT user_id FROM user_settings WHERE key IN (${LEGACY_KEY_PLACEHOLDERS})`)
    .all(...LEGACY_KEYS) as Array<{ user_id: number }>;
  if (holders.length === 0) return;

  db.transaction(() => {
    if (!isNodeMode()) {
      for (const { user_id } of holders) migrateUserOffLegacyKeys(db, user_id);
    }
    db.prepare(`DELETE FROM user_settings WHERE key IN (${LEGACY_KEY_PLACEHOLDERS})`).run(
      ...LEGACY_KEYS,
    );
  }).immediate(); // reads (getUserSettingsRaw) before it writes (#603, #748)
}

/**
 * Re-syncs the locked hosted uploader from env every boot, so a rotated
 * LURKER_NODE_UPLOAD_API_KEY or changed caps take effect. No-op until the seed
 * has created the row.
 */
export function reconcileHostedUploaderFromEnv(db: Database.Database): void {
  if (!isNodeMode()) return;
  const rowId = findHostedRow(db);
  if (rowId == null) return;
  const { config_json, secrets_enc } = hostedConfigFromEnv();
  db.prepare(
    `UPDATE uploader_config SET config_json = ?, secrets_enc = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(config_json, secrets_enc, rowId);
}

/**
 * Rewrites the `hoarder` driver id to `dropper` (#537), including the denormalized
 * upload_history.provider display string. Must run after reconcileLegacyUploadSettings
 * and before reconcileHostedUploaderFromEnv. getDriver() also accepts `hoarder` as an alias.
 */
export function renameHoarderDriver(db: Database.Database): void {
  const run = db.transaction(() => {
    db.prepare(`UPDATE uploader_config SET driver = 'dropper' WHERE driver = 'hoarder'`).run();
    db.prepare(`UPDATE upload_history SET provider = 'dropper' WHERE provider = 'hoarder'`).run();
  });
  run();
}
