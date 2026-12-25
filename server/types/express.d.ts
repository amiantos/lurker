// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Request fields set by middleware/auth.ts. Optional because handlers ahead of
// the middleware see a bare request.

import type { User } from '../db/users.js';
import type { Session } from '../db/sessions.js';

declare global {
  namespace Express {
    interface Request {
      user?: User;
      session?: Session;
      apiToken?: { id: number | bigint; scope: string };
      oauthToken?: { id: number; appId: number };
    }
  }
}
