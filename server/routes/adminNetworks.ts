// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Instance network presets and the lockdown (#298). With allow_user_defined
// off, users may only connect to preset hosts; services/networkPolicy enforces it.
// No refuseOnNode() guard: the control plane does not manage networks.

import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  listEnabledInstanceNetworks,
  listInstanceNetworks,
  getInstanceNetwork,
  createInstanceNetwork,
  updateInstanceNetwork,
  deleteInstanceNetwork,
  type InstanceNetworkInput,
} from '../db/instanceNetworks.js';
import { allowUserDefinedNetworks, setAllowUserDefinedNetworks } from '../db/instanceSettings.js';
import { parseChannelNames } from '../../shared/channels.js';

const router = Router();

function bool(body: unknown, key: string): boolean | undefined {
  const v = (body as Record<string, unknown> | null)?.[key];
  return typeof v === 'boolean' ? v : undefined;
}

// Accepts an array or a comma-separated string, as default_channel does.
// Undefined means not given, so a PATCH leaves the stored list alone.
function parseChannels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) && typeof raw !== 'string') return undefined;
  return parseChannelNames(raw);
}

// `lurker` is the catalogue's marker for the "#lurker available" badge, not a tag.
const RESERVED_TAG = 'lurker';
function parseTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) && typeof raw !== 'string') return undefined;
  const parts = Array.isArray(raw) ? raw : raw.split(',');
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    const tag = part.trim().toLowerCase();
    if (tag && tag !== RESERVED_TAG && !out.includes(tag)) out.push(tag);
  }
  return out;
}

// null or '' clears the count, undefined is absent, a returned string is an error.
function parseCount(raw: unknown, label: string): number | null | undefined | string {
  if (raw === undefined) return undefined;
  const given = typeof raw === 'string' ? raw.trim() : raw;
  if (given === null || given === '') return null;
  // Digits only for a string: Number() would take '0x10' and '1e3'.
  const n =
    typeof given === 'number'
      ? given
      : typeof given === 'string' && /^\d+$/.test(given)
        ? Number(given)
        : NaN;
  if (!Number.isSafeInteger(n) || n < 0) return `invalid ${label}: ${String(raw)}`;
  return n;
}

// Zero while locked down leaves no reachable network for anyone, admin included.
function usablePresetCount(): number {
  return listEnabledInstanceNetworks().length;
}

const STRANDED =
  'that would leave users with no network they are allowed to connect to — allow user-defined networks first, or add another';

function readInput(body: unknown, partial: boolean): InstanceNetworkInput | { error: string } {
  const b = (body || {}) as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : undefined;
  const host = typeof b.host === 'string' ? b.host.trim() : undefined;

  // A PATCH may omit name or host, but may not blank one.
  if (!partial && (!name || !host)) return { error: 'name and host are required' };
  if (name !== undefined && !name) return { error: 'name cannot be empty' };
  if (host !== undefined && !host) return { error: 'host cannot be empty' };

  let port: number | undefined;
  if (b.port !== undefined) {
    port = Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { error: `invalid port: ${String(b.port)}` };
    }
  }

  const input: InstanceNetworkInput = {} as InstanceNetworkInput;
  if (name !== undefined) input.name = name;
  if (host !== undefined) input.host = host;
  if (port !== undefined) input.port = port;
  const tls = bool(b, 'tls');
  if (tls !== undefined) input.tls = tls;
  const sasl = bool(b, 'saslLikelyRequired');
  if (sasl !== undefined) input.saslLikelyRequired = sasl;
  const channels = parseChannels(b.channels);
  if (channels !== undefined) input.channels = channels;
  const tags = parseTags(b.tags);
  if (tags !== undefined) input.tags = tags;
  const users = parseCount(b.users, 'user count');
  if (typeof users === 'string') return { error: users };
  if (users !== undefined) input.users = users;
  const channelCount = parseCount(b.channelCount, 'channel count');
  if (typeof channelCount === 'string') return { error: channelCount };
  if (channelCount !== undefined) input.channelCount = channelCount;
  return input;
}

router.get('/', (_req: Request, res: Response) => {
  res.json({
    presets: listInstanceNetworks(),
    allowUserDefined: allowUserDefinedNetworks(),
  });
});

router.post('/', (req: Request, res: Response) => {
  const input = readInput(req.body, false);
  if ('error' in input) {
    res.status(400).json({ error: input.error });
    return;
  }
  res.status(201).json({ preset: createInstanceNetwork(input) });
});

router.patch('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const existing = getInstanceNetwork(id);
  if (!existing) {
    res.status(404).json({ error: 'preset not found' });
    return;
  }
  const input = readInput(req.body, true);
  if ('error' in input) {
    res.status(400).json({ error: input.error });
    return;
  }
  res.json({ preset: updateInstanceNetwork(id, input) });
});

router.delete('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const existing = getInstanceNetwork(id);
  if (!existing) {
    res.status(404).json({ error: 'preset not found' });
    return;
  }
  if (existing.enabled && !allowUserDefinedNetworks() && usablePresetCount() <= 1) {
    res.status(409).json({ error: STRANDED });
    return;
  }
  deleteInstanceNetwork(id);
  res.json({ ok: true });
});

router.put('/policy', (req: Request, res: Response) => {
  const allow = bool(req.body, 'allowUserDefined');
  if (allow === undefined) {
    res.status(400).json({ error: 'allowUserDefined must be a boolean' });
    return;
  }
  if (!allow && usablePresetCount() === 0) {
    res.status(409).json({
      error: 'add at least one network before restricting users to the listed ones',
    });
    return;
  }
  setAllowUserDefinedNetworks(allow);
  res.json({ ok: true, allowUserDefined: allow });
});

export default router;
