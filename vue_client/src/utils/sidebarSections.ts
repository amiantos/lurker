// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useFavoritesStore } from '../stores/favorites.js';
import { useCategoriesStore } from '../stores/categories.js';
import type { FavoritesOrder } from './bufferOrder.js';

// What sits above the networks in the sidebar, as bufferOrder walks it:
// FRIENDS, FAVORITES, then the custom categories (#1531), and the keys of
// every row in them, which their network groups leave out. One owner, so
// keyboard nav and the quick switcher can't drift from each other or from
// the list (see favorites.orderInjection, which this wraps).
export function sidebarSectionOrder(): FavoritesOrder {
  const favorites = useFavoritesStore().orderInjection;
  const categories = useCategoriesStore();
  return {
    friends: favorites.friends,
    channels: favorites.channels,
    categories: categories.sections,
    excludeKeys: new Set([...favorites.excludeKeys, ...categories.memberKeys]),
  };
}
