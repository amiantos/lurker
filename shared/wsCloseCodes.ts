// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Lurker's own WebSocket close codes, in the 4000–4999 range the RFC reserves for
// applications.

/**
 * The account's sessions were revoked (#855). Reconnecting can only 401, so the
 * client must stop and send the user to sign in.
 */
export const WS_CLOSE_SESSION_REVOKED = 4001;
