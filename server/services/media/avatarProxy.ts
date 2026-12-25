// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client-facing URL for another user's avatar (IRCv3 metadata, #607): the
// byte-cache CDN URL when cached, else the authenticated proxy route (#1190).
// Null without the previews decoder: untrusted images are never fetched in-process.
// Kept out of ircMetadata.ts so its pure helpers import without a database
// (publicObjectUrl reads the byte-cache index).

import { previewsEnabled } from '../../utils/previews.js';
import { mintAvatarToken } from './mediaProxyToken.js';
import { avatarCacheKey } from '../previewCache/config.js';
import { publicObjectUrl } from '../previewCache/publicUrl.js';

export function avatarClientUrl(origin: string): string | null {
  if (!previewsEnabled()) return null;
  try {
    return (
      publicObjectUrl(avatarCacheKey(origin)) ??
      `/api/link-preview/avatar/${mintAvatarToken(origin)}`
    );
  } catch {
    return null;
  }
}
