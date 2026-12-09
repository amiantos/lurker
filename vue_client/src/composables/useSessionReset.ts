// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { useHighlightsStore } from '../stores/highlights.js';
import { useReactionsStore } from '../stores/reactions.js';
import { useBookmarksStore } from '../stores/bookmarks.js';
import { useHighlightRulesStore } from '../stores/highlightRules.js';
import { resetAliases } from '../stores/aliases.js';
import { useInputHistoryStore } from '../stores/inputHistory.js';
import { useNavHistoryStore } from '../stores/navHistory.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useDraftStore } from '../stores/drafts.js';
import { usePushSubscriptionsStore } from '../stores/pushSubscriptions.js';
import { resetPushState } from './usePush.js';
import { usePinsStore } from '../stores/pins.js';
import { useFavoritesStore } from '../stores/favorites.js';
import { useCategoriesStore } from '../stores/categories.js';
import { useNetworkPresetsStore } from '../stores/networkPresets.js';
import { useSheepStore } from '../stores/sheep.js';
import { useAvatarSetsStore } from '../stores/avatarSets.js';
import { useThreadsStore } from '../stores/threads.js';
import { resetSocket } from './useSocket.js';
import { useMergeBuffersStore } from '../stores/mergeBuffers.js';
import { useFishTargetsStore } from '../stores/fishTargets.js';
import { resetPresence } from './usePresence.js';
import { resetScrollState } from './useScrollState.js';
import { resetOnboarding } from './useOnboarding.js';
import { resetAccountLimits } from './useAccountLimits.js';
import { clearAppBadgeNow } from './useAppBadge.js';
import { resetExpandedRuns } from './expandedRuns.js';

// Wipe every session-scoped piece of client state so the next user (after
// logout or invite redemption) starts from a clean slate. The auth store is
// the caller's responsibility — clear or set `auth.user` *before* invoking,
// so the WS reconnect arm in useSocket.onclose sees the right value if any
// late close handlers fire.
export function resetSession(): void {
  resetSocket();
  const buffers = useBuffersStore();
  buffers.resetTimers();
  buffers.$reset();
  useNetworksStore().$reset();
  useSettingsStore().$reset();
  useHighlightsStore().$reset();
  // The reactions seen on the last account's lines, and its picker if open.
  useReactionsStore().$reset();
  // Saved messages are per-account and this store holds fetched ROWS, not just ids —
  // leaving them would show the next user the previous one's saved conversations. It was
  // never in this list; the `bookmark-ids-snapshot` frame used to overwrite the id set on
  // every connect, which hid the gap for the ids and never covered the rows at all.
  useBookmarksStore().$reset();
  useHighlightRulesStore().$reset();
  resetAliases();
  useInputHistoryStore().$reset();
  useNavHistoryStore().$reset();
  useRecentBuffersStore().$reset();
  const drafts = useDraftStore();
  drafts.resetTimers();
  drafts.$reset();
  usePushSubscriptionsStore().$reset();
  resetPushState();
  usePinsStore().$reset();
  useFavoritesStore().$reset();
  useCategoriesStore().$reset();
  useMergeBuffersStore().$reset();
  useFishTargetsStore().$reset();
  // Instance policy is the same for everyone on the box, but the *fetched* flag
  // isn't — leaving it loaded would hand the next user a picker built from a
  // response fetched under someone else's session.
  useNetworkPresetsStore().$reset();
  // The flock is the account's; it walks off with the session.
  useSheepStore().reset();
  resetAccountLimits();
  // Uploaded avatar sets are the account's too; the bundled set's manifest
  // isn't, but refetching it is one cached request.
  useAvatarSetsStore().$reset();
  // The followed reply threads (root excerpts included) and any open panel are
  // the account's (#1225).
  useThreadsStore().$reset();
  resetPresence();
  resetScrollState();
  // The event summaries the last account had opened (#1525).
  resetExpandedRuns();
  // Closing the first-run flow unmounts it, which is what drops the half-filled
  // form (nick, SASL password) with it — the next user re-evaluates from scratch.
  resetOnboarding();
  // Drop the PWA app-icon badge so a stale highlight count doesn't outlive the
  // session. buffers.$reset() above already zeroes the total, but clear
  // explicitly in case the Badging watcher isn't wired in this context.
  clearAppBadgeNow();
}
