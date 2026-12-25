// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// User-facing uploader management (#514); the admin half is in routes/admin.ts.
// Secrets are write-only: a response carries only `secretsSet`, and an edit that
// omits a secret keeps the stored one.

import express, { type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { getUserSettings, setUserSetting, deleteUserSetting } from '../db/settings.js';
import {
  getUploaderConfig,
  createUploaderConfig,
  updateUploaderConfig,
  deleteUploaderConfig,
  toDetail,
  toSummary,
  type UploaderConfigRow,
} from '../db/uploaderConfig.js';
import { allowUserDefinedUploaders } from '../db/instanceSettings.js';
import { listAllowedUploaders } from '../services/uploadProviders/resolve.js';
import { getDriver, driverIds, type UploadDriver } from '../services/uploadProviders/index.js';
import { isNodeMode } from '../utils/edition.js';
import { capText } from '../utils/capText.js';

const router = express.Router();
router.use(requireAuth);

/** The chosen uploader's row id. Unset means the instance default. */
const SELECTION_KEY = 'uploads.uploader_id';

const MAX_LABEL_LEN = 64;
const MAX_VALUE_LEN = 2048;

interface DriverDescriptor {
  driver: string;
  label: string;
  configSchema: UploadDriver['configSchema'];
  creatable: boolean;
}

/**
 * Includes non-creatable drivers: an owned row of one (a migrated `hoarder`
 * row) is still editable and needs its schema for the edit form.
 */
function visibleDrivers(): DriverDescriptor[] {
  const out: DriverDescriptor[] = [];
  for (const id of driverIds) {
    const d = getDriver(id);
    if (!d) continue;
    if (d.capabilities.selfHostOnly && isNodeMode()) continue;
    out.push({
      driver: d.driver,
      label: d.label,
      configSchema: d.configSchema,
      creatable: Boolean(d.capabilities.creatable),
    });
  }
  return out;
}

/** An instance row is never owned here, even by an admin: it is edited through
 *  the admin API only. */
function isOwnedBy(row: UploaderConfigRow, userId: number): boolean {
  return row.scope === 'user' && row.owner_user_id === userId;
}

function projectForUser(row: UploaderConfigRow, userId: number) {
  const base = {
    ...toSummary(row),
    scope: row.scope,
    enabled: row.enabled === 1,
    editable: isOwnedBy(row, userId),
  };
  // An instance row's config (endpoint, bucket) is not shown to users.
  if (!isOwnedBy(row, userId)) return base;
  const detail = toDetail(row);
  return { ...base, config: detail.config, secretsSet: detail.secretsSet };
}

/** `partial` (a PATCH) skips the required check: an omitted secret keeps the
 *  stored one. */
function validateValues(
  driver: UploadDriver,
  values: Record<string, unknown>,
  { partial }: { partial: boolean },
): string | null {
  for (const [k, v] of Object.entries(values)) {
    if (!driver.configSchema.some((f) => f.key === k)) return `unknown config field: ${k}`;
    if (typeof v !== 'string') return `config field must be a string: ${k}`;
    if (v.length > MAX_VALUE_LEN) return `config field is too long: ${k}`;
  }
  const refused = driver.validateConfig?.(values as Record<string, string>);
  if (refused) return refused;
  if (partial) return null;
  for (const f of driver.configSchema) {
    if (f.required && !String(values[f.key] ?? '').trim()) return `${f.label} is required`;
  }
  return null;
}

function readValues(body: unknown): Record<string, string> | null {
  const raw = (body as { values?: unknown } | null)?.values;
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, string>;
}

function readLabel(body: unknown): string | undefined {
  const raw = (body as { label?: unknown } | null)?.label;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? capText(trimmed, MAX_LABEL_LEN) : undefined;
}

router.get('/', (req: Request, res: Response) => {
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';
  const allowed = listAllowedUploaders(userId, isAdmin);

  const settings = getUserSettings(userId);
  const savedId = settings[SELECTION_KEY];
  const selectedId =
    typeof savedId === 'number' && allowed.some((r) => r.id === savedId) ? savedId : null;

  res.json({
    uploaders: allowed.map((r) => projectForUser(r, userId)),
    selectedId,
    allowUserDefined: allowUserDefinedUploaders(),
    drivers: visibleDrivers(),
  });
});

/** `id: null` selects the instance default. */
router.put('/selection', (req: Request, res: Response) => {
  const userId = req.user!.id;
  const id = (req.body as { id?: unknown } | null)?.id ?? null;

  if (id === null) {
    deleteUserSetting(userId, SELECTION_KEY);
    res.json({ ok: true, selectedId: null });
    return;
  }
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'id must be an integer or null' });
    return;
  }
  // The same set resolveUploader() consults, so an accepted selection resolves.
  const allowed = listAllowedUploaders(userId, req.user!.role === 'admin');
  if (!allowed.some((r) => r.id === id)) {
    res.status(400).json({ error: 'that uploader is not available to you' });
    return;
  }
  setUserSetting(userId, SELECTION_KEY, id);
  res.json({ ok: true, selectedId: id });
});

router.post('/', (req: Request, res: Response) => {
  const userId = req.user!.id;

  if (!allowUserDefinedUploaders()) {
    res.status(403).json({ error: 'this server does not allow personal uploaders' });
    return;
  }
  const driverId = (req.body as { driver?: unknown } | null)?.driver;
  if (typeof driverId !== 'string' || !driverId) {
    res.status(400).json({ error: 'driver is required' });
    return;
  }
  const driver = getDriver(driverId);
  if (!driver || !driver.capabilities.creatable) {
    res.status(400).json({ error: `unknown upload driver: ${driverId}` });
    return;
  }
  if (driver.capabilities.selfHostOnly && isNodeMode()) {
    res.status(400).json({ error: `${driver.label} is not available on this server` });
    return;
  }
  const values = readValues(req.body);
  if (!values) {
    res.status(400).json({ error: 'values must be an object' });
    return;
  }
  const invalid = validateValues(driver, values, { partial: false });
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }

  const id = createUploaderConfig({
    scope: 'user',
    ownerUserId: userId,
    driver: driverId,
    label: readLabel(req.body),
    values,
  });
  res.status(201).json(projectForUser(getUploaderConfig(id)!, userId));
});

router.patch('/:id', (req: Request, res: Response) => {
  const userId = req.user!.id;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const row = getUploaderConfig(id);
  // 404 for any row the caller does not own, so ids cannot be probed.
  if (!row || !isOwnedBy(row, userId)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  const driver = getDriver(row.driver);
  if (!driver) {
    res.status(400).json({ error: `unknown upload driver: ${row.driver}` });
    return;
  }
  const values = readValues(req.body);
  if (!values) {
    res.status(400).json({ error: 'values must be an object' });
    return;
  }
  const invalid = validateValues(driver, values, { partial: true });
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }
  const enabled = (req.body as { enabled?: unknown } | null)?.enabled;

  updateUploaderConfig(id, {
    label: readLabel(req.body),
    values,
    enabled: typeof enabled === 'boolean' ? enabled : undefined,
  });
  res.json(projectForUser(getUploaderConfig(id)!, userId));
});

router.delete('/:id', (req: Request, res: Response) => {
  const userId = req.user!.id;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const row = getUploaderConfig(id);
  if (!row || !isOwnedBy(row, userId)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  deleteUploaderConfig(id);
  // A dangling selection would fall back to the instance default silently.
  if (getUserSettings(userId)[SELECTION_KEY] === id) deleteUserSetting(userId, SELECTION_KEY);
  res.json({ ok: true });
});

export default router;
