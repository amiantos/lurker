// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Instance-scoped uploaders and their policy (#514, #299). Mounted under the
// admin router, which supplies requireAuth + requireAdmin.
//
// Turning allow_user_defined off blocks new personal uploaders; existing ones
// keep working.

import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  getUploaderConfig,
  listInstanceUploaders,
  createUploaderConfig,
  updateUploaderConfig,
  deleteUploaderConfig,
  setInstanceDefault,
  toDetail,
} from '../db/uploaderConfig.js';
import {
  allowUserDefinedUploaders,
  setAllowUserDefinedUploaders,
  setUploadCeilingMb,
} from '../db/instanceSettings.js';
import { uploadCeilingMb } from '../services/uploads/uploadLimits.js';
import { fanOutUploadLimitsToAll } from '../services/ws/wsHub.js';
import { BUILT_IN_INSTANCE_DRIVERS } from '../db/uploaderConfigSeed.js';
import { getDriver, driverIds } from '../services/uploadProviders/index.js';
import { isNodeMode } from '../utils/edition.js';
import { capText } from '../utils/capText.js';

const router = Router();

const MAX_LABEL_LEN = 64;
const MAX_VALUE_LEN = 2048;

/** A hosted cell's uploader is re-derived from the operator env on every boot,
 *  so a write here would be reverted on the next deploy. */
function refuseOnNode(res: Response): boolean {
  if (!isNodeMode()) return false;
  res.status(409).json({ error: 'the uploader is managed by the control plane in node edition' });
  return true;
}

/** Non-creatable drivers are listed too: an instance row can exist for one
 *  (the seeded x0/local, a locked hosted dropper) and needs its schema. */
function visibleDrivers() {
  return driverIds
    .map((id) => getDriver(id)!)
    .map((d) => ({
      driver: d.driver,
      label: d.label,
      configSchema: d.configSchema,
      creatable: Boolean(d.capabilities.creatable),
    }));
}

function validateValues(
  driverId: string,
  values: Record<string, unknown>,
  { partial }: { partial: boolean },
): string | null {
  const driver = getDriver(driverId);
  if (!driver) return `unknown upload driver: ${driverId}`;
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

function bool(body: unknown, key: string): boolean | undefined {
  const v = (body as Record<string, unknown> | null)?.[key];
  return typeof v === 'boolean' ? v : undefined;
}

/** Built-ins are disable-only: reconcileBuiltInUploaders re-creates them on
 *  boot, and deleting `local` would orphan the files already on disk.
 *  Not keyed off `creatable`: catbox is both a built-in and creatable. */
function isBuiltIn(driverId: string): boolean {
  return BUILT_IN_INSTANCE_DRIVERS.includes(driverId);
}

router.get('/', (_req: Request, res: Response) => {
  res.json({
    uploaders: listInstanceUploaders().map((row) => {
      const detail = { ...toDetail(row), builtIn: isBuiltIn(row.driver) };
      // A locked row is the hosted operator's; its config is withheld even
      // from a cell tenant who holds the admin role.
      if (row.locked === 1) return { ...detail, config: {}, secretsSet: {} };
      return detail;
    }),
    allowUserDefined: allowUserDefinedUploaders(),
    maxUploadMb: uploadCeilingMb(),
    drivers: visibleDrivers(),
    managed: isNodeMode(),
  });
});

router.post('/', (req: Request, res: Response) => {
  if (refuseOnNode(res)) return;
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
  const values = readValues(req.body);
  if (!values) {
    res.status(400).json({ error: 'values must be an object' });
    return;
  }
  const invalid = validateValues(driverId, values, { partial: false });
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }
  const id = createUploaderConfig({
    scope: 'instance',
    driver: driverId,
    label: readLabel(req.body),
    values,
    offeredToUsers: bool(req.body, 'offeredToUsers') ?? true,
  });
  res.status(201).json(toDetail(getUploaderConfig(id)!));
});

router.patch('/:id', (req: Request, res: Response) => {
  if (refuseOnNode(res)) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const row = getUploaderConfig(id);
  if (!row || row.scope !== 'instance') {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (row.locked === 1) {
    res
      .status(409)
      .json({ error: 'this uploader is managed by the operator and cannot be edited' });
    return;
  }
  const values = readValues(req.body);
  if (!values) {
    res.status(400).json({ error: 'values must be an object' });
    return;
  }
  const invalid = validateValues(row.driver, values, { partial: true });
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }
  // Accounts that have not picked an uploader resolve to the default.
  if (row.is_default === 1 && bool(req.body, 'enabled') === false) {
    res.status(409).json({ error: 'choose another default before disabling this uploader' });
    return;
  }
  updateUploaderConfig(id, {
    label: readLabel(req.body),
    values,
    enabled: bool(req.body, 'enabled'),
    offeredToUsers: bool(req.body, 'offeredToUsers'),
  });
  res.json(toDetail(getUploaderConfig(id)!));
});

router.put('/:id/default', (req: Request, res: Response) => {
  if (refuseOnNode(res)) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const row = getUploaderConfig(id);
  if (!row || row.scope !== 'instance') {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (row.enabled !== 1) {
    res.status(409).json({ error: 'enable this uploader before making it the default' });
    return;
  }
  setInstanceDefault(id);
  res.json({ ok: true });
});

router.delete('/:id', (req: Request, res: Response) => {
  if (refuseOnNode(res)) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const row = getUploaderConfig(id);
  if (!row || row.scope !== 'instance') {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (isBuiltIn(row.driver)) {
    res.status(409).json({ error: 'built-in uploaders can be disabled, but not deleted' });
    return;
  }
  if (row.is_default === 1) {
    res.status(409).json({ error: 'choose another default before deleting this uploader' });
    return;
  }
  deleteUploaderConfig(id);
  res.json({ ok: true });
});

/**
 * The instance upload ceiling in MiB (#1131), which bounds every account's own
 * cap. No upper bound: an upload session refuses what would breach the
 * free-disk floor.
 */
router.put('/ceiling', (req: Request, res: Response) => {
  if (refuseOnNode(res)) return;
  const mb = (req.body as { maxUploadMb?: unknown } | null)?.maxUploadMb;
  if (typeof mb !== 'number' || !Number.isSafeInteger(mb) || mb < 1) {
    res.status(400).json({ error: 'maxUploadMb must be a whole number of MB, at least 1' });
    return;
  }
  setUploadCeilingMb(mb);
  fanOutUploadLimitsToAll();
  res.json({ ok: true, maxUploadMb: uploadCeilingMb() });
});

router.put('/policy', (req: Request, res: Response) => {
  if (refuseOnNode(res)) return;
  const allow = bool(req.body, 'allowUserDefined');
  if (allow === undefined) {
    res.status(400).json({ error: 'allowUserDefined must be a boolean' });
    return;
  }
  setAllowUserDefinedUploaders(allow);
  res.json({ ok: true, allowUserDefined: allow });
});

export default router;
