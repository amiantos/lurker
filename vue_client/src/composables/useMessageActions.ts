// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import {
  BanIcon,
  BookmarkCheckIcon,
  BookmarkIcon,
  CopyIcon,
  CopyPlusIcon,
  FaceSlightlySmilingPlusIcon,
  LinkIcon,
  MessageSquareQuoteIcon,
  MessageSquareReplyIcon,
  TrashIcon,
} from '@lucide/vue';
import type { LucideIcon } from '@lucide/vue';
import type { ContextMenuItem } from './useContextMenu.js';
import { useBookmarksStore } from '../stores/bookmarks.js';
import { useReactionsStore } from '../stores/reactions.js';
import { useRedactionsStore } from '../stores/redactions.js';
import type { Redaction } from '../../../shared/redaction.js';
import { tagSupport, useNetworksStore } from '../stores/networks.js';
import { isChannelTarget, isDccChatTarget } from '../../../shared/channels.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useContextMenu } from './useContextMenu.js';
import { copyQuoteFor } from '../utils/replyText.js';

export interface MessageLike {
  id?: number | null;
  nick?: string;
  text?: string;
  self?: boolean;
  userhost?: string;
  // Null on the app-scoped system buffer, which has no owning network.
  networkId?: number | null;
  network_id?: number | null;
  target?: string;
  // buffers(id); present on rows that came from the server, absent on local ones.
  bufferId?: number;
  // IRCv3 msgid. Absent without message-tags and on lines sent before
  // echo-message stamped them.
  msgid?: string;
  // End-to-end encrypted; reactions are cleartext tags, so none here.
  e2e?: boolean;
  // The line as sent, on an own notice that chat.notice_buffer kept in the
  // server buffer (#1174).
  sentTo?: { target: string; text: string };
  // Sent to the user alone and shown in a channel (+channel-context, #1614);
  // a reply or a reaction would tell the channel about a line it never saw.
  private?: boolean;
  type?: string;
  // The row's own deletion (#1013); the live overlay is in useRedactionsStore.
  redaction?: Redaction;
}

// Whether a reply tag can name this line. An /e2e line's msgid is its
// ciphertext's; the :server: console and =nick DCC chats are not IRC targets.
// The server re-checks (replySendMsgid).
export function replyable(m: MessageLike): boolean {
  return (
    m.id != null &&
    !!m.msgid &&
    !m.e2e &&
    !m.private &&
    (m.type === 'message' || m.type === 'action' || m.type === 'notice') &&
    !!m.target &&
    !m.target.startsWith(':') &&
    !isDccChatTarget(m.target)
  );
}

// A DM or a DCC chat: a Reply there puts no `nick: ` in the draft (#1015;
// halloy skips it in queries too).
export function privateTarget(target: string | null | undefined): boolean {
  return !!target && !isChannelTarget(target) && !target.startsWith(':');
}

// Independent of reactions (#1101): irc.so takes a reply tag but not
// +draft/unreact, and a network without echo-message takes replies but no
// reactions.
export function replyTagsGoOut(networkId: number | null | undefined): boolean {
  if (networkId == null) return false;
  return tagSupport(useNetworksStore().states[networkId]).reply;
}

export function reactionsGoOut(networkId: number | null | undefined): boolean {
  if (networkId == null) return false;
  return tagSupport(useNetworksStore().states[networkId]).react;
}

export function redactionsGoOut(networkId: number | null | undefined): boolean {
  if (networkId == null) return false;
  return tagSupport(useNetworksStore().states[networkId]).redact;
}

// Whether Delete is offered (#1013): a line with a msgid, on a network that
// negotiated the cap, that is an own line or anyone's in a channel where the
// user holds a prefix mode, which is who ergo lets REDACT.
export function deletable(m: MessageLike): boolean {
  // Not replyable(): an /e2e line is deletable, since a REDACT names the
  // msgid the network knows it by.
  if (m.id == null || !m.msgid || m.redaction || m.private) return false;
  if (m.type !== 'message' && m.type !== 'action' && m.type !== 'notice') return false;
  // An own notice kept in the server buffer was sent to a nick, and the
  // REDACT goes to them (redactSendTarget).
  const keptNotice = !!m.sentTo && !!m.self && m.type === 'notice';
  if (!m.target || isDccChatTarget(m.target)) return false;
  if (m.target.startsWith(':') && !keptNotice) return false;
  const networkId = m.networkId ?? m.network_id;
  if (!redactionsGoOut(networkId)) return false;
  if (m.self) return true;
  if (!m.target || !isChannelTarget(m.target) || networkId == null) return false;
  const networks = useNetworksStore();
  const members = useBuffersStore().findByTarget(networkId, m.target)?.members ?? [];
  const me = members.find((x) => networks.isOwnNick(networkId, x.nick));
  return !!me && me.modes.length > 0;
}

export interface MessageContext {
  networkId: number;
  onReply(message: MessageLike): void;
  onQuote(message: MessageLike): void;
  onIgnore(message: MessageLike): void;
}

export type MessageActionKey =
  | 'reply'
  | 'quote'
  | 'react'
  | 'copy'
  | 'copyQuote'
  | 'link'
  | 'save'
  | 'delete'
  | 'ignore';

export interface MessageAction {
  key: MessageActionKey;
  label: string;
  icon: LucideIcon;
  active?: boolean;
}

export interface MessageActionsAPI {
  buildActions(message: MessageLike | null | undefined): MessageAction[];
  run(key: MessageActionKey, message: MessageLike, ctx: MessageContext): void;
  buildItems(message: MessageLike | null | undefined, ctx: MessageContext): ContextMenuItem[];
  openMenu(
    message: MessageLike | null | undefined,
    ctx: MessageContext,
    x: number,
    y: number,
    triggerEl?: Element | null,
  ): void;
}

// The per-message actions behind MessageList's hover bar and context menu.
// buildActions runs for every rendered row on every render, so it returns
// plain descriptors with no per-row closures; clicks go through run().
export function useMessageActions(): MessageActionsAPI {
  const bookmarks = useBookmarksStore();
  const reactions = useReactionsStore();
  const buffers = useBuffersStore();
  const menu = useContextMenu();

  // The buffer a permalink addresses, or null: app-scoped system lines have no
  // route and useJumpToMessage rejects `:server:` consoles. The row's bufferId
  // comes first: findByTarget can fall to an O(buffers) scan per row (#327).
  function linkBufferId(message: MessageLike): number | null {
    const networkId = message.networkId ?? message.network_id;
    if (message.id == null || networkId == null) return null;
    if (!message.target || message.target.startsWith(':server:')) return null;
    const bufferId =
      typeof message.bufferId === 'number'
        ? message.bufferId
        : buffers.findByTarget(networkId, message.target)?.id;
    return bufferId ?? null;
  }

  function messageLink(message: MessageLike): string | null {
    const bufferId = linkBufferId(message);
    if (bufferId == null) return null;
    return `${window.location.origin}/buffer/${bufferId}?msg=${message.id}`;
  }

  function copyQuoteText(message: MessageLike): string {
    return copyQuoteFor({
      nick: message.nick ?? '',
      type: message.type,
      text: message.text ?? '',
    });
  }

  function buildActions(message: MessageLike | null | undefined): MessageAction[] {
    if (!message) return [];
    const actions: MessageAction[] = [];
    // A deleted line (#1013) has no text to react to, answer, quote or copy.
    const redaction = useRedactionsStore().get(message);
    if (redaction && !message.redaction) message = { ...message, redaction, text: '' };

    // A reaction replies to the line's msgid. Notices take none (the server's
    // reactionSendTarget).
    if (
      replyable(message) &&
      !message.redaction &&
      message.type !== 'notice' &&
      reactionsGoOut(message.networkId ?? message.network_id)
    ) {
      actions.push({ key: 'react', label: 'React', icon: FaceSlightlySmilingPlusIcon });
    }

    const addressable = !message.self && !!message.nick;

    const tagsGoOut = replyTagsGoOut(message.networkId ?? message.network_id);

    // A reply to an own line (#997) or in a DM carries no `nick: ` address, so
    // it is offered only where the reply tag goes out.
    const unaddressed = !!message.self || privateTarget(message.target);
    if (message.redaction || message.private) {
      // No reply to a deleted line, nor to one the channel never saw.
    } else if (addressable && !unaddressed) {
      actions.push({
        key: 'reply',
        label: `Reply to ${message.nick}`,
        icon: MessageSquareReplyIcon,
      });
    } else if (unaddressed && message.nick && replyable(message) && tagsGoOut) {
      const label = message.self ? 'Reply to yourself' : `Reply to ${message.nick}`;
      actions.push({ key: 'reply', label, icon: MessageSquareReplyIcon });
    }

    // Quote (#1119) is plain text, so it needs no network and no msgid.
    // MessageList hands over the row as displayed: a relayed line is already
    // unwrapped, and unwrapping again would misread a bridge's `<bob> hi`.
    if (message.nick && message.text) {
      actions.push({
        key: 'quote',
        label: `Quote ${message.nick}`,
        icon: MessageSquareQuoteIcon,
      });
    }

    if (message.text) {
      actions.push({ key: 'copy', label: 'Copy text', icon: CopyIcon });
    }

    if (message.nick && message.text) {
      actions.push({ key: 'copyQuote', label: 'Copy quote', icon: CopyPlusIcon });
    }

    if (linkBufferId(message) != null) {
      actions.push({ key: 'link', label: 'Copy link to message', icon: LinkIcon });
    }

    // A system-buffer line (networkId null) can't be saved: bookmarks are
    // ownership-checked through the network (db/bookmarks.ts), and system lines
    // have their own id sequence, so isSaved(id) would match another message.
    const networkId = message.networkId ?? message.network_id;
    if (message.id != null && networkId != null) {
      const saved = bookmarks.isSaved(message.id);
      actions.push({
        key: 'save',
        label: saved ? 'Remove bookmark' : 'Save message',
        icon: saved ? BookmarkCheckIcon : BookmarkIcon,
        active: saved,
      });
    }

    if (deletable(message)) {
      actions.push({ key: 'delete', label: 'Delete message', icon: TrashIcon });
    }

    if (addressable) {
      actions.push({ key: 'ignore', label: `Ignore ${message.nick}…`, icon: BanIcon });
    }

    return actions;
  }

  function run(key: MessageActionKey, message: MessageLike, ctx: MessageContext): void {
    switch (key) {
      case 'reply':
        ctx.onReply(message);
        break;
      case 'quote':
        ctx.onQuote(message);
        break;
      case 'react':
        reactions.openPicker({
          id: message.id,
          networkId: message.networkId ?? message.network_id ?? null,
          nick: message.nick,
          text: message.text,
        });
        break;
      case 'copy':
        if (navigator.clipboard) {
          navigator.clipboard.writeText(String(message.text || '')).catch(() => {});
        }
        break;
      case 'copyQuote':
        if (navigator.clipboard) {
          navigator.clipboard.writeText(copyQuoteText(message)).catch(() => {});
        }
        break;
      case 'link': {
        const url = messageLink(message);
        if (url && navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
        break;
      }
      case 'save':
        bookmarks.toggle(message);
        break;
      case 'delete':
        // DeleteMessageModal confirms, takes the optional reason (#1591) and
        // sends the redact. The line blanks only when the network's REDACT
        // comes back.
        if (message.id == null) break;
        useRedactionsStore().openPrompt({
          id: message.id,
          networkId: message.networkId ?? message.network_id ?? ctx.networkId,
          target: message.sentTo?.target ?? message.target,
          nick: message.nick,
          text: message.sentTo?.text ?? message.text,
        });
        break;
      case 'ignore':
        ctx.onIgnore(message);
        break;
    }
  }

  function buildItems(
    message: MessageLike | null | undefined,
    ctx: MessageContext,
  ): ContextMenuItem[] {
    if (!message) return [];
    return buildActions(message).map((a) => ({
      label: a.label,
      icon: a.icon,
      // The menu stays open while state moves on, so Save/Remove does what its
      // label said, not the opposite of whatever is true at the tap (#1136).
      onClick:
        a.key === 'save'
          ? () => bookmarks.setSaved(message, !a.active)
          : () => run(a.key, message, ctx),
    }));
  }

  function openMenu(
    message: MessageLike | null | undefined,
    ctx: MessageContext,
    x: number,
    y: number,
    triggerEl: Element | null = null,
  ): void {
    if (!message) return;
    const items = buildItems(message, ctx);
    if (items.length === 0) return;
    menu.open(items, x, y, triggerEl);
  }

  return { buildActions, run, buildItems, openMenu };
}
