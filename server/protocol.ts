// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// WebSocket + REST protocol version. Native app binaries and self-hosted servers
// update independently, so old and new must interoperate (#569):
//   1. Additive-only: new verbs, frame kinds and fields may be added; an existing
//      field's meaning or type is never repurposed.
//   2. Unknown is never fatal: both sides tolerate unknown fields, the client
//      drops an unrecognized frame `kind`, the server answers an unrecognized
//      verb with a non-fatal `error` frame.
//   3. PROTOCOL_VERSION bumps only for a change rule 1 cannot express.
// Advertised in GET /api/config and the `snapshot` frame; a client announces its
// version with `?v=<n>` on the /ws upgrade.

// Version 2 (Lurker 2.7.0) removed WS `search` and its `search-result` frame
// (#799). The RPE2E and reply-thread verbs dropped in 2.9.0 are still answered,
// empty, so that needed no bump.
export const PROTOCOL_VERSION = 2;

// Oldest client version accepted on the WS upgrade; older gets HTTP 426.
// A version 1 client still works: its `search` gets a non-fatal `search_removed` error.
export const MIN_PROTOCOL_VERSION = 1;
