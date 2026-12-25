// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// On-demand rerun of the schema-version-9 buffer case fold (#289), for forks
// that appear after it ran. Also covers DMs and non-`#` channel prefixes.
// Safe on a live database: one WAL transaction with a busy timeout.

import Database from 'better-sqlite3';
import path from 'path';
import {
  foldBufferCase,
  FOLD_VALIDATED_SCHEMA_VERSION,
  type FoldReport,
} from '../server/db/foldBufferCase.js';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(
    [
      'Fold case-forked buffers into their canonical (most-messages) casing.',
      '',
      'Usage: tsx tools/fold-buffer-case.ts [--apply] [--channels-only]',
      '',
      '  (no flags)        Dry run: report what would be folded, change nothing.',
      '  --apply           Apply the fold in a single transaction.',
      '  --channels-only   Only #-prefixed channels (the v9 migration scope).',
      '                    Default also folds DMs and &/+/! channel prefixes.',
      '',
      'DATABASE_PATH selects the database.',
    ].join('\n'),
  );
  process.exit(0);
}

const apply = argv.includes('--apply');
const scope = argv.includes('--channels-only') ? 'channels' : 'all';

const dbPath = process.env.DATABASE_PATH || path.join(import.meta.dirname, '../data/lurker.db');

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

// Runs only at the audited schema version: a later migration could add a
// buffer-keyed table the fold does not cover, leaving a half-folded buffer.
const hasMeta = db
  .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_meta'`)
  .get();
const schemaVersion = hasMeta
  ? Number(
      (
        db.prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`).get() as
          | { value: string }
          | undefined
      )?.value ?? 0,
    )
  : 0;
if (schemaVersion !== FOLD_VALIDATED_SCHEMA_VERSION) {
  console.error(
    `Refusing to run: database schema_version is ${schemaVersion}, but this tool was ` +
      `validated against ${FOLD_VALIDATED_SCHEMA_VERSION}.`,
  );
  console.error(
    'The schema has changed since the fold was last audited. Re-check that foldBufferCase ' +
      'still covers every buffer-keyed table, then bump FOLD_VALIDATED_SCHEMA_VERSION.',
  );
  db.close();
  process.exit(1);
}

function printReport(report: FoldReport): void {
  const totalRows = Object.values(report.rowsAffected).reduce((a, b) => a + b, 0);
  console.log(`\nDatabase: ${dbPath}`);
  console.log(`Scope:    ${report.scope === 'all' ? 'channels + DMs' : 'channels only'}`);
  console.log(`Mode:     ${report.applied ? 'APPLIED' : 'dry run (no changes written)'}\n`);

  if (report.forks.length === 0 && totalRows === 0) {
    console.log('No forked buffers found — nothing to fold.\n');
    return;
  }

  if (report.forks.length > 0) {
    console.log(`Forked buffers (${report.forks.length}):`);
    for (const f of report.forks) {
      const variants = f.variants
        .slice()
        .sort((a, b) => b.messages - a.messages)
        .map((v) => `${v.target}=${v.messages}`)
        .join(', ');
      console.log(`  net ${f.networkId}: [${variants}]  ->  ${f.canonical}`);
    }
    console.log('');
  }

  console.log(`Rows ${report.applied ? 'folded' : 'to fold'} per table:`);
  for (const [table, n] of Object.entries(report.rowsAffected)) {
    if (n > 0) console.log(`  ${table.padEnd(24)} ${n}`);
  }
  console.log(`  ${'TOTAL'.padEnd(24)} ${totalRows}\n`);

  if (!report.applied && totalRows > 0) {
    console.log('Re-run with --apply to write these changes.\n');
  }
}

try {
  const report = foldBufferCase(db, { scope, dryRun: !apply });
  printReport(report);
} finally {
  db.close();
}
