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
import { stopAliasWait } from '../lib/commands/aliasWait.js';
import { useInputHistoryStore } from '../stores/inputHistory.js';
import { useNavHistoryStore } from '../stores/navHistory.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useDraftStore } from '../stores/drafts.js';
import { usePushSubscriptionsStore } from '../stores/pushSubscriptions.js';
import { resetPushState } from './usePush.js';
import { usePinsStore } from '../stores/pins.js';
import { useFavoritesStore } from '../stores/favorites.js';
import { useCategoriesStore } from '../stores/categories.js';
import { useBufferNumbersStore } from '../stores/bufferNumbers.js';
import { useTopReactionsStore } from '../stores/topReactions.js';
import { useNetworkPresetsStore } from '../stores/networkPresets.js';
import { useSheepStore } from '../stores/sheep.js';
import { useAvatarSetsStore } from '../stores/avatarSets.js';
import { resetSocket } from './useSocket.js';
import { useMergeBuffersStore } from '../stores/mergeBuffers.js';
import { useFishTargetsStore } from '../stores/fishTargets.js';
import { resetPresence } from './usePresence.js';
import { resetScrollState } from './useScrollState.js';
import { resetOnboarding } from './useOnboarding.js';
import { resetAccountLimits } from './useAccountLimits.js';
import { clearAppBadgeNow } from './useAppBadge.js';
import { resetExpandedRuns } from './expandedRuns.js';

// Clears all session-scoped client state. Set or clear `auth.user` before
// calling, so the reconnect arm in useSocket.onclose sees the right value.
export function resetSession(): void {
  resetSocket();
  const buffers = useBuffersStore();
  buffers.resetTimers();
  buffers.$reset();
  useNetworksStore().$reset();
  useSettingsStore().$reset();
  useHighlightsStore().$reset();
  useReactionsStore().$reset();
  // Holds fetched rows, not just ids: left in place, the next user would see
  // the previous account's saved messages.
  useBookmarksStore().$reset();
  useHighlightRulesStore().$reset();
  resetAliases();
  // An alias waiting on a timer (#1731) would speak as whoever signs in next.
  stopAliasWait();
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
  useBufferNumbersStore().$reset();
  useTopReactionsStore().$reset();
  useMergeBuffersStore().$reset();
  useFishTargetsStore().$reset();
  // Instance policy is shared, but the fetched flag is per session.
  useNetworkPresetsStore().$reset();
  useSheepStore().reset();
  resetAccountLimits();
  useAvatarSetsStore().$reset();
  resetPresence();
  resetScrollState();
  resetExpandedRuns();
  // Unmounting the first-run flow drops its half-filled form (nick, SASL password).
  resetOnboarding();
  // Explicit in case the Badging watcher is not wired in this context.
  clearAppBadgeNow();
}
