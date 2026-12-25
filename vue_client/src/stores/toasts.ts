// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';

let nextId = 1;

// Action callbacks, keyed by toast id. Kept out of Pinia state so $reset,
// devtools and persistence never see a function.
const actionHandlers = new Map<number, Array<() => void>>();

export type ToastKind =
  | 'highlight'
  | 'dm'
  | 'always_notify'
  | 'kicked'
  | 'notify'
  | 'info'
  | 'warn'
  | 'error';

// A button inside the toast, e.g. "Join" on a channel invite. The whole-toast
// click only activates an existing buffer.
export interface ToastAction {
  label: string;
  onClick: () => void;
  tone?: 'good' | 'bad' | 'muted';
}

export interface ToastActionLabel {
  label: string;
  tone?: 'good' | 'bad' | 'muted';
}

export interface Toast {
  id: number;
  title: string;
  body: string;
  networkId?: number;
  target?: string;
  messageId?: number;
  kind: ToastKind;
  // The onClicks are in actionHandlers, in the same order.
  actions?: ToastActionLabel[];
  /** False hides the ×, for a toast whose buttons are the only answers (#1085). */
  dismissible?: boolean;
}

export interface ToastOptions {
  title: string;
  body: string;
  networkId?: number;
  target?: string;
  messageId?: number;
  kind?: ToastKind;
  ttlMs?: number;
  /** Shorthand for `actions: [action]`. */
  action?: ToastAction;
  actions?: ToastAction[];
  dismissible?: boolean;
}

export const useToastsStore = defineStore('toasts', {
  state: () => ({
    items: [] as Toast[],
  }),
  actions: {
    push({
      title,
      body,
      networkId,
      target,
      messageId,
      kind = 'highlight',
      ttlMs = 5000,
      action,
      actions,
      dismissible,
    }: ToastOptions) {
      const id = nextId++;
      const all = actions ?? (action ? [action] : []);
      if (all.length)
        actionHandlers.set(
          id,
          all.map((a) => a.onClick),
        );
      this.items.push({
        id,
        title,
        body,
        networkId,
        target,
        messageId,
        kind,
        actions: all.length ? all.map(({ label, tone }) => ({ label, tone })) : undefined,
        dismissible,
      });
      if (ttlMs > 0) {
        setTimeout(() => this.dismiss(id), ttlMs);
      }
      return id;
    },
    runAction(id: number, index = 0) {
      actionHandlers.get(id)?.[index]?.();
    },
    dismiss(id: number) {
      actionHandlers.delete(id);
      const idx = this.items.findIndex((t) => t.id === id);
      if (idx >= 0) this.items.splice(idx, 1);
    },
    clear() {
      actionHandlers.clear();
      this.items = [];
    },
  },
});
