// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The DCC entries shared by every menu on a person (#1085, #1157). No reverse
// (passive) entries: when the server can't listen, a send goes passive on its
// own and a chat says to use `/dcc chat -passive`.

import { FileUpIcon, LockIcon, MessageSquareIcon } from '@lucide/vue';

import type { ContextMenuItem } from './useContextMenu.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useDccStore } from '../stores/dcc.js';
import { useNetworksStore } from '../stores/networks.js';
import { useToastsStore } from '../stores/toasts.js';

export interface DccActionOptions {
  /** Runs before the action: a modal closing itself, say. */
  before?: () => void;
}

/** Empty when DCC is off or the account has neither grant, so a caller can
 *  spread it in unconditionally. */
export function dccActionItems(
  networkId: number,
  nick: string,
  opts: DccActionOptions = {},
): ContextMenuItem[] {
  const dcc = useDccStore();
  const items: ContextMenuItem[] = [];
  const chat = (secure: boolean) => async (): Promise<void> => {
    try {
      await dcc.openChat(networkId, nick, false, secure);
      // After the request, so a modal stays open when it fails.
      opts.before?.();
      // The `=nick` buffer materializes from the server's first notice, so
      // activate by target.
      useBuffersStore().activate(networkId, `=${nick}`);
    } catch (e: any) {
      // Server refusals arrive as notices in the buffer; this is the request
      // itself failing.
      useToastsStore().push({
        kind: 'info',
        title: `DCC chat with ${nick}`,
        body: e?.message || 'failed',
        ttlMs: 5000,
      });
    }
  };
  // Hidden while a chat with them is live: the server would only answer
  // "Already in a DCC chat".
  if (dcc.canChat && !useNetworksStore().isDccChatLive(networkId, nick)) {
    items.push(
      { label: 'Chat (DCC)', icon: MessageSquareIcon, onClick: chat(false) },
      { label: 'Secure Chat (DCC)', icon: LockIcon, onClick: chat(true) },
    );
  }
  if (dcc.canSend) {
    const send = (secure: boolean) => (): void => {
      opts.before?.();
      dcc.openSendTo(networkId, nick, secure);
    };
    items.push(
      { label: 'Send File (DCC)…', icon: FileUpIcon, onClick: send(false) },
      { label: 'Secure Send File (DCC)…', icon: LockIcon, onClick: send(true) },
    );
  }
  return items.length ? [{ divider: true }, { heading: 'DCC' }, ...items] : [];
}
