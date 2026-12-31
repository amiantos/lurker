// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// MUST be first: redirects DATABASE_PATH before anything opens the db.
import '../test-utils/isolateDb.js';
import { describe, it, expect } from 'vitest';
import { createUser } from '../db/users.js';
import { recent } from '../db/systemMessages.js';
import { noteStall } from './stallNotice.js';

describe('noteStall', () => {
  const user = createUser('stall-user');
  const stallLines = () => recent(user.id).filter((l) => l.text.startsWith('Server stalled'));

  it('keeps a short stall on the console', () => {
    noteStall(1999);
    expect(stallLines()).toEqual([]);
  });

  // A hosted cell has no admin, so the line is everyone's, and for that reason
  // carries no word of what the work was or whose.
  it('writes a long stall for every user, with its length and nothing else', () => {
    noteStall(6044);
    expect(stallLines()).toHaveLength(1);
    expect(stallLines()[0]).toMatchObject({
      level: 'error',
      userId: null,
      text: 'Server stalled for 6.0s (the server log says on what)',
    });
  });
});
