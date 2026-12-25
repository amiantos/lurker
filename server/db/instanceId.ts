// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Namespaces engine connection ids (`<instance>:<userId>:<networkId>`), whose
// rowids would otherwise collide when two instances share one engine. When both
// users are on the same network the engine's dial check cannot tell colliding
// ids apart (same host, port and TLS), and one user's connection would be
// exposed to another. Stored in the database
// so it travels with the rowids it namespaces. Not a secret.

import { randomBytes } from 'node:crypto';
import db from './index.js';

const KEY = 'engine_instance_id';

let cached: string | null = null;

function read(): string | null {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(KEY) as
    | { value: string }
    | undefined;
  return row?.value || null;
}

export function instanceId(): string {
  if (cached) return cached;
  const existing = read();
  if (existing) return (cached = existing);
  // DO NOTHING + re-read: a deploy can briefly run two processes against this
  // file, and the one that loses the insert must adopt the winner's id.
  db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING').run(
    KEY,
    randomBytes(16).toString('hex'),
  );
  const settled = read();
  if (!settled) throw new Error('could not establish an instance id');
  return (cached = settled);
}

export function resetInstanceIdForTests(): void {
  cached = null;
}
