// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Runs before every server test file (vitest.config.ts setupFiles).

// The send pacer allows five short lines at once, then one every 2 s (#1149),
// which would stall any test that joins a few channels. A test about pacing
// sets `process.env.LURKER_SEND_PACING = '1'` in its file or describe.
process.env.LURKER_SEND_PACING = '0';
