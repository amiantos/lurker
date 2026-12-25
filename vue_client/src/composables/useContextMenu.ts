// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { reactive } from 'vue';
import { SquareCheckIcon, SquareIcon, type LucideIcon } from '@lucide/vue';

// One global context menu. State is module-level so every caller shares it;
// <ContextMenu /> is mounted once in App.vue.

export interface ContextMenuItem {
  label?: string;
  onClick?: () => void;
  icon?: LucideIcon;
  disabled?: boolean;
  divider?: boolean;
  // Non-interactive group label; other fields ignored.
  heading?: string;
  // Non-interactive line of muted text; other fields ignored.
  note?: string;
  // A second menu opened beside this row; `onClick` is ignored. One level deep.
  submenu?: ContextMenuItem[];
}

// `onClick` gets the state to switch to, fixed when the menu was built, so a
// click does what the box showed (#1136).
export function checkboxItem(
  label: string,
  checked: boolean,
  onClick: (next: boolean) => void,
): ContextMenuItem {
  return { label, icon: checked ? SquareCheckIcon : SquareIcon, onClick: () => onClick(!checked) };
}

export interface ContextMenuState {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuItem[];
  // The element that opened the menu. ContextMenu's click-outside listener
  // ignores it so a re-click reaches open().
  triggerEl: Element | null;
}

export interface ContextMenuAPI {
  state: ContextMenuState;
  open(items: ContextMenuItem[], x: number, y: number, triggerEl?: Element | null): void;
  close(): void;
}

const state = reactive<ContextMenuState>({
  open: false,
  x: 0,
  y: 0,
  items: [],
  triggerEl: null,
});

function closeMenu(): void {
  state.open = false;
  state.items = [];
  state.triggerEl = null;
}

export function useContextMenu(): ContextMenuAPI {
  return {
    state,
    open(items: ContextMenuItem[], x: number, y: number, triggerEl: Element | null = null): void {
      // Re-opening from the same trigger closes the menu. The toggle lives here:
      // a pointerdown in the click-outside listener can't cancel the click that
      // follows, which would reopen the menu.
      if (state.open && triggerEl && state.triggerEl === triggerEl) {
        closeMenu();
        return;
      }
      if (!Array.isArray(items) || items.length === 0) return;
      state.items = items;
      state.x = x;
      state.y = y;
      state.triggerEl = triggerEl;
      state.open = true;
    },
    close(): void {
      closeMenu();
    },
  };
}
