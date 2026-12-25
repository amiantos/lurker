// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Mints an account recovery link from a shell, for a sole admin locked out of
// Admin → Users (#855). Only the token's SHA-256 is stored.
//
// Opens a bare connection instead of importing server/db/index.ts, which runs
// the migration and seed pipeline: a second process migrating a database the
// running server is writing risks SQLITE_BUSY.

import Database from 'better-sqlite3';
import path from 'path';
import {
  generateRecoveryToken,
  hashRecoveryToken,
  recoveryExpiresAt,
} from '../server/db/accountRecoveryToken.js';
import { parseRecoveryLinkArgs } from './recoveryLinkArgs.js';

const argv = process.argv.slice(2);

function usage(exitCode = 0): never {
  console.log(
    [
      'Mint a single-use account recovery link.',
      '',
      'Usage: tsx tools/recovery-link.ts <username> [--url <origin>]',
      '',
      '  <username>      The account to recover. Matched case-insensitively.',
      '  --url <origin>  Public origin for the link (e.g. https://lurker.example.com).',
      '                  --url=<origin> works too. Defaults to the first entry',
      '                  in WEBAUTHN_ORIGIN.',
      '',
      'DATABASE_PATH selects the database.',
    ].join('\n'),
  );
  process.exit(exitCode);
}

if (argv.includes('--help') || argv.includes('-h')) usage(0);
if (argv.length === 0) usage(1);

const { username, origin, error } = parseRecoveryLinkArgs(argv, process.env);
// Checked before username: `--url` with no value also yields no username, and
// the specific error is more useful than the usage text.
if (error) {
  console.error(error);
  process.exit(1);
}
if (!username) usage(1);

// A hosted cell's sign-in belongs to the control plane; redeeming a link here
// would drop sessions the control plane still believes live.
if ((process.env.LURKER_EDITION || '').trim().toLowerCase() === 'node') {
  console.error(
    'This is a hosted cell — sign-in is managed by the control plane, which has its own password reset.',
  );
  process.exit(1);
}

const dbPath = process.env.DATABASE_PATH || path.join(import.meta.dirname, '../data/lurker.db');

// fileMustExist: otherwise a wrong DATABASE_PATH creates an empty database and
// fails the table probe below with a misleading message.
let db: Database.Database;
try {
  db = new Database(dbPath, { fileMustExist: true });
} catch (_err) {
  console.error(`No database at ${dbPath}. Set DATABASE_PATH, or run this where the server runs.`);
  process.exit(1);
}
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

const hasTable = db
  .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_recovery_tokens'`)
  .get();
if (!hasTable) {
  console.error(
    `${dbPath} has no account_recovery_tokens table — start the server once to migrate it.`,
  );
  process.exit(1);
}

const user = db
  .prepare('SELECT id, username FROM users WHERE username = ? COLLATE NOCASE')
  .get(username) as { id: number; username: string } | undefined;
if (!user) {
  console.error(`No account named '${username}' in ${dbPath}.`);
  process.exit(1);
}

// created_by is null: no user issued it.
const token = generateRecoveryToken();
db.prepare(
  `INSERT INTO account_recovery_tokens (token_hash, user_id, created_by, expires_at)
   VALUES (?, ?, NULL, ?)
   ON CONFLICT(user_id) DO UPDATE SET
     token_hash = excluded.token_hash,
     created_by = excluded.created_by,
     expires_at = excluded.expires_at,
     created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
).run(hashRecoveryToken(token), user.id, recoveryExpiresAt());

console.log('');
console.log(`Recovery link for ${user.username} (expires in 24 hours, single use):`);
console.log('');
console.log(`  ${origin}/recover/${token}`);
console.log('');
console.log('This is the only time it is shown. Any previous link for this account is now dead.');
