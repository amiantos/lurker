// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The database, opened and brought up to the current schema by importing this
// file. The work is in schema/, and the numbered steps run in the order they
// are imported here: each was written to run after the ones before it.
import db from './schema/connection.js';
import './schema/01-columns.js';
import './schema/02-versions-1-11.js';
import './schema/03-versions-12-17.js';
import './schema/04-versions-18-on.js';
import './schema/05-seeds-and-version.js';
import './schema/06-walDrain.js';

export { DATABASE_FILE, BOOT_BUSY_TIMEOUT_MS, BUSY_TIMEOUT_MS } from './schema/connection.js';
export {
  ensureIndexCurrent,
  ensureHighlightIndexesCurrent,
  backfillFirstAdmin,
} from './schema/helpers.js';
export { ensureMessagesFts } from './schema/messagesFts.js';
export { demoteLegacyServerStatusNotices } from './schema/01-columns.js';
export { EARLY_PRUNE_TYPES_SQL, ensureNoiseIndexCurrent } from './schema/03-versions-12-17.js';
export { ensureUnreadTriggersCurrent } from './schema/05-seeds-and-version.js';
export { drainWal, endBootPhase } from './schema/06-walDrain.js';

export default db;
