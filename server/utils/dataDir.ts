// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The directory holding the SQLite DB and the files beside it: DATABASE_PATH's
// directory when set, else ./data in the repo.

import path from 'path';

export function resolveDataDir(): string {
  if (process.env.DATABASE_PATH) return path.dirname(process.env.DATABASE_PATH);
  return path.join(import.meta.dirname, '../../data');
}
