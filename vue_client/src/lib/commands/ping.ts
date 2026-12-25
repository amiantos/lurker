// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Who a bare `/ping` means in the buffer it was typed in.

import { dccChatPeer, isChannelTarget } from '../../../../shared/channels.js';

/**
 * The person a buffer is a conversation with, or '' for a channel or a
 * pseudo-buffer. A DCC chat answers its peer, not the `=nick` buffer name:
 * `/ping` goes out as a CTCP on the IRC wire (#270).
 */
export function bufferPeer(target: string | null | undefined): string {
  if (!target || isChannelTarget(target) || target.startsWith(':')) return '';
  return dccChatPeer(target);
}
