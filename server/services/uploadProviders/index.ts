// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import * as x0 from './x0.js';
import * as catbox from './catbox.js';
import * as dropper from './dropper.js';
import * as local from './local.js';
import * as zipline from './zipline.js';
import * as chibisafe from './chibisafe.js';
import * as s3 from './s3.js';
import type { UploadDriver } from './types.js';

export type {
  ContentClass,
  ConfigField,
  DriverCapabilities,
  UploadMeta,
  UploadResult,
  UploadDriver,
} from './types.js';

const DRIVERS: Record<string, UploadDriver> = {
  [x0.driver]: x0,
  [catbox.driver]: catbox,
  [dropper.driver]: dropper,
  [local.driver]: local,
  [zipline.driver]: zipline,
  [chibisafe.driver]: chibisafe,
  [s3.driver]: s3,
};

export const driverIds = Object.keys(DRIVERS);

/**
 * Renamed driver ids (#537). The old id persists in `uploader_config.driver`
 * and in `.lurk` exports, which can be imported at any time, so it must resolve.
 */
const DEPRECATED_DRIVER_IDS: Record<string, string | undefined> = {
  hoarder: 'dropper',
};

export function getDriver(id: string): UploadDriver | null {
  const direct = DRIVERS[id];
  if (direct) return direct;
  // Not chained: with no alias, `DRIVERS[undefined]` would miss only because
  // the key coerces to the string "undefined".
  const alias = DEPRECATED_DRIVER_IDS[id];
  return alias ? (DRIVERS[alias] ?? null) : null;
}

/** Keys not in the schema are dropped: the schema is the allowlist. Used on
 *  write so `config_json` never holds a secret. */
export function splitConfigBySchema(
  driver: UploadDriver,
  values: Record<string, string>,
): { config: Record<string, string>; secrets: Record<string, string> } {
  const config: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const field of driver.configSchema) {
    const v = values[field.key];
    if (v == null) continue;
    if (field.type === 'secret') secrets[field.key] = v;
    else config[field.key] = v;
  }
  return { config, secrets };
}
