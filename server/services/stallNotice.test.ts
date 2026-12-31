// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// MUST be first: redirects DATABASE_PATH before anything opens the db.
import '../test-utils/isolateDb.js';
import { describe, it, expect } from 'vitest';
import { createUser } from '../db/users.js';
import { recent } from '../db/systemMessages.js';
import { noteStallForAdmins } from './stallNotice.js';

describe('noteStallForAdmins', () => {
  const admin = createUser('stall-admin', { role: 'admin' });
  const user = createUser('stall-user');
  const stallLines = (userId: number) =>
    recent(userId).filter((l) => l.text.startsWith('Event loop stalled'));

  it('keeps a short stall on the console', () => {
    noteStallForAdmins(1999, 'longest work just before: ws history (1990ms)');
    expect(stallLines(admin.id)).toEqual([]);
  });

  it('writes a long stall to an admin, with its context, and to nobody else', () => {
    noteStallForAdmins(6044, 'longest work just before: irc x4012, mostly quit (user 7) (5890ms)');
    const lines = stallLines(admin.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'error',
      text: 'Event loop stalled 6.0s; longest work just before: irc x4012, mostly quit (user 7) (5890ms)',
    });
    expect(stallLines(user.id)).toEqual([]);
  });

  it('says only how long when nothing was timed', () => {
    noteStallForAdmins(78115, null);
    expect(stallLines(admin.id).map((l) => l.text)).toContain('Event loop stalled 78.1s');
  });
});
