// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The rows of the phone top bar's kebab menu (#1484). The split between bar
// and menu is fixed, not measured, so the bar is the same on every phone and
// for every account.

import { ArchiveIcon, PencilLineIcon, PlusIcon, ShareIcon, ShieldCogIcon } from '@lucide/vue';
import type { ContextMenuItem } from '../composables/useContextMenu.js';

export interface ListBarMenuState {
  sharesOff?: boolean;
  /** The dcc store's entryShown. */
  dcc: boolean;
  dccPending: number;
  admin: boolean;
}

export interface ListBarMenuActions {
  shares: () => void;
  dcc: () => void;
  addNetwork: () => void;
  editList: () => void;
  admin: () => void;
}

export function listBarMenuItems(
  state: ListBarMenuState,
  actions: ListBarMenuActions,
): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    {
      // Short: a menu row does not wrap. The row opens the account-limits
      // window, which gives the reason.
      label: state.sharesOff ? 'Shares (off)' : 'Shares',
      icon: ShareIcon,
      onClick: actions.shares,
    },
  ];
  if (state.dcc) {
    const n = state.dccPending;
    items.push({
      // The count is a snapshot from when the menu opened.
      label: n > 0 ? `DCC — ${n} ${n === 1 ? 'offer' : 'offers'} waiting` : 'DCC',
      icon: ArchiveIcon,
      onClick: actions.dcc,
    });
  }
  items.push({ label: 'Add network', icon: PlusIcon, onClick: actions.addNetwork });
  // A finger drags nothing outside the list's edit mode (#1658).
  items.push({ label: 'Edit list', icon: PencilLineIcon, onClick: actions.editList });
  if (state.admin) {
    items.push({ label: 'Admin panel', icon: ShieldCogIcon, onClick: actions.admin });
  }
  return items;
}
