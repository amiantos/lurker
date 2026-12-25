// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Hosted (node) edition uploads go through the operator-run dropper, with
// credentials from the environment. A tenant must never see or set these keys.

import { DEFAULT_UPLOAD_CEILING_MB } from '../../../shared/settingsRegistry.js';
import { getOption } from '../settingsRegistry.js';

/** Provider id forced for every upload in node edition. */
export const NODE_UPLOAD_PROVIDER_ID = 'dropper';

/** Shaped to match what the hoarder provider's `upload()` expects. */
export function nodeUploadSecrets(): { url: string; api_key: string } {
  return {
    url: (process.env.LURKER_NODE_UPLOAD_URL || '').trim(),
    api_key: (process.env.LURKER_NODE_UPLOAD_API_KEY || '').trim(),
  };
}

export function nodeUploadConfigured(): boolean {
  const { url, api_key } = nodeUploadSecrets();
  return Boolean(url && api_key);
}

// Clamped to the setting's [min,max] so a typo'd env value cannot break every
// upload on the cell; unset or malformed falls back to the registry default.
function intOverride(envName: string, settingKey: string): number {
  const opt = getOption(settingKey);
  const fallback = opt && typeof opt.default === 'number' ? opt.default : 0;
  const raw = (process.env[envName] || '').trim();
  const n = raw ? Math.floor(Number(raw)) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const min = opt?.type === 'int' ? opt.min : n;
  const max = opt?.type === 'int' && typeof opt.max === 'number' ? opt.max : n;
  return Math.min(Math.max(n, min), max);
}

// The env var is the cell's upload ceiling, unclamped (#1131). The registry
// default is 0 ("the ceiling"), so unset or malformed falls back to the install
// default, never to 0.
function ceilingOverride(envName: string): number {
  const raw = (process.env[envName] || '').trim();
  const n = raw ? Math.floor(Number(raw)) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_UPLOAD_CEILING_MB;
}

/**
 * Image-pipeline limits for node edition, read from the environment and not
 * from tenant settings: a tenant could otherwise lift their own size cap with a
 * direct settings write.
 */
export function nodeUploadLimits(): { maxMb: number; maxDim: number; quality: number } {
  return {
    maxMb: ceilingOverride('LURKER_NODE_UPLOAD_MAX_MB'),
    maxDim: intOverride('LURKER_NODE_UPLOAD_MAX_DIM', 'uploads.image.max_dimension'),
    quality: intOverride('LURKER_NODE_UPLOAD_QUALITY', 'uploads.image.quality'),
  };
}
