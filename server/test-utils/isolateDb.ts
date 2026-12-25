// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll } from 'vitest';

// Import before any module that reaches db/index.js, which opens its SQLite
// file at module load: a top-level `process.env.DATABASE_PATH = …` in the test
// runs after its static imports, too late to keep it off the real data/lurker.db.
if (!process.env.DATABASE_PATH) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-'));
  process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');
  // Registers on the importing file's root suite. The better-sqlite3 handle is
  // still open; unlinking an open file is valid.
  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
}
