// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client-side wrapper around the shared consolidation algorithm: a re-export,
// plus the client-only conveniences that have no place in the shared module.

import type { ConsolidationGroup } from '../../../shared/consolidate.js';

// The words for a run's user limit. Here and not in the shared module because
// a summary's wording is each client's own, and here and not in the list
// because a copied log says it the same way.
export function limitPhrase(g: ConsolidationGroup): string {
  if (g.kind === 'limitRemoved') return 'user limit removed';
  return g.value ? `user limit set to ${g.value}` : 'user limit set';
}

export {
  consolidateRows,
  consolidateMessages,
  CONSOLIDATABLE_TYPES,
} from '../../../shared/consolidate.js';
