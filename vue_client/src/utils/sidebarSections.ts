// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useFavoritesStore } from '../stores/favorites.js';
import { useCategoriesStore } from '../stores/categories.js';
import type { FavoritesOrder } from './bufferOrder.js';

// The sections above the networks in the sidebar: FRIENDS, FAVORITES, then the custom categories
// (#1531), and the keys of their rows, which the network groups leave out. Shared by keyboard nav
// and the quick switcher.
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
