// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import {
  BanIcon,
  CopyIcon,
  GavelIcon,
  IdCardIcon,
  MailIcon,
  MessageSquareReplyIcon,
  MicIcon,
  MicOffIcon,
  ShieldHalfIcon,
  StickyNoteIcon,
  UserLockIcon,
  UserMinusIcon,
  UserPlusIcon,
  UserXIcon,
} from '@lucide/vue';
import type { ContextMenuItem } from './useContextMenu.js';
import { idFor, useBuffersStore } from '../stores/buffers.js';
import { useFavoritesStore } from '../stores/favorites.js';
import { useNickNotesStore } from '../stores/nickNotes.js';
import { useWhoisStore } from '../stores/whois.js';
import { useContextMenu } from './useContextMenu.js';
import { dccActionItems } from './dccActionItems.js';
import { socketSend } from './useSocket.js';
import { historyCountBy } from '../lib/historyPaging.js';
import { addressNick } from './useComposerOverlay.js';
import { privateTarget } from './useMessageActions.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { hasRankAtLeast } from '../../../shared/channelModes.js';
import { useNetworksStore } from '../stores/networks.js';

export interface MemberLike {
  nick: string;
  modes?: string[];
  away?: boolean;
  user?: string | null;
  host?: string | null;
}

export interface MemberContext {
  networkId: number;
  isSelf(member: MemberLike | string): boolean;
  onIgnore(member: MemberLike | string): void;
  // With a channel target and a moderating rank in `selfModes`, buildItems
  // appends the kick/ban/op/voice actions.
  channel?: string | null;
  selfModes?: string[];
}

export interface MemberActionsAPI {
  buildItems(
    member: MemberLike | string | null | undefined,
    ctx: MemberContext | null | undefined,
  ): ContextMenuItem[];
  openMenuFor(
    member: MemberLike | string | null | undefined,
    ctx: MemberContext | null | undefined,
    x: number,
    y: number,
    triggerEl?: Element | null,
  ): void;
  openMenuFromButton(
    member: MemberLike | string | null | undefined,
    ctx: MemberContext | null | undefined,
    buttonEl: Element | null,
  ): void;
}

function nickOf(m: MemberLike | string): string {
  return typeof m === 'string' ? m : m.nick;
}

function modesOf(m: MemberLike | string): string[] {
  return typeof m === 'string' || !Array.isArray(m.modes) ? [] : m.modes;
}

// Host mask (*!*@host), or a nick mask when the host is not known yet. The
// WHO issued on join normally backfills it.
function maskFor(member: MemberLike | string): string {
  const host = typeof member === 'string' ? null : member.host;
  return host ? `*!*@${host}` : `${nickOf(member)}!*@*`;
}

// null = cancelled; '' = no reason, a bare KICK.
function promptKickReason(): string | null {
  const r = window.prompt('Kick reason (optional):', '');
  return r === null ? null : r.trim();
}

function kickLine(channel: string, nick: string, reason: string): string {
  return reason ? `KICK ${channel} ${nick} :${reason}` : `KICK ${channel} ${nick}`;
}

// One member menu for right-click, row tap and the kebab. The caller owns UI
// state such as the ignore modal and passes callbacks in the context.
export function useMemberActions(): MemberActionsAPI {
  const buffers = useBuffersStore();
  const favorites = useFavoritesStore();
  const nickNotes = useNickNotesStore();
  const whois = useWhoisStore();
  const menu = useContextMenu();

  function buildItems(
    member: MemberLike | string | null | undefined,
    ctx: MemberContext | null | undefined,
  ): ContextMenuItem[] {
    if (!member || !ctx) return [];
    const nick = nickOf(member);
    const isSelf = ctx.isSelf(member);
    const hasNote = nickNotes.hasNote(ctx.networkId, nick);
    const items: ContextMenuItem[] = [];
    // Not in a DM, where the line goes to them anyway (#1015).
    if (!isSelf && !privateTarget(ctx.channel)) {
      items.push({
        label: `Reply to ${nick}`,
        icon: MessageSquareReplyIcon,
        onClick: () => addressNick(nick),
      });
    }
    items.push({
      label: 'Copy Nickname',
      icon: CopyIcon,
      // writeText rejects without clipboard permission or in an insecure
      // context, and the API can be absent.
      onClick: () => {
        navigator.clipboard?.writeText(nick).catch(() => {});
      },
    });
    items.push({ divider: true });
    items.push({
      label: 'View Profile…',
      icon: IdCardIcon,
      onClick: () => whois.openViewer(ctx.networkId, nick),
    });
    if (!isSelf) {
      items.push({
        label: 'Send DM',
        icon: MailIcon,
        onClick: () => buffers.openDm(ctx.networkId, nick),
      });
    }
    items.push({
      label: hasNote ? 'Edit Note…' : 'Add Note…',
      icon: StickyNoteIcon,
      onClick: () => nickNotes.openEditor(ctx.networkId, nick),
    });
    if (!isSelf) {
      const isFriend = favorites.isFavorite(ctx.networkId, nick);
      items.push(
        isFriend
          ? {
              label: 'Remove from Friends',
              icon: UserMinusIcon,
              onClick: () => favorites.unfavorite(ctx.networkId, nick),
            }
          : {
              label: 'Add to Friends',
              icon: UserPlusIcon,
              // The server refuses to favorite a closed buffer, and this
              // member may have no DM yet. open-buffer goes first on the same
              // socket and does not steal focus.
              onClick: () => {
                // Without countBy the server sizes the first backlog slice in
                // 'event' units even for users paging by renderable lines.
                socketSend({
                  type: 'open-buffer',
                  networkId: ctx.networkId,
                  target: nick,
                  countBy: historyCountBy({
                    networkId: ctx.networkId,
                    bufferId: idFor(ctx.networkId, nick),
                  }),
                });
                favorites.favorite(ctx.networkId, nick);
              },
            },
      );
      items.push({
        label: 'Ignore…',
        icon: BanIcon,
        onClick: () => ctx.onIgnore(member),
      });
      items.push(...dccActionItems(ctx.networkId, nick));
    }

    // Operator actions send a raw line and let the server's MODE/KICK echo
    // update state; nothing is mutated optimistically.
    // `isChannelTarget` returns a plain boolean, not a type predicate, so the
    // `typeof` check is what narrows. A cast would let a non-string through.
    const channel =
      typeof ctx.channel === 'string' && isChannelTarget(ctx.channel) ? ctx.channel : null;
    const selfModes = Array.isArray(ctx.selfModes) ? ctx.selfModes : [];
    // Ranked by the network's own PREFIX, so an unknown rank letter above
    // halfop still passes.
    const prefix = useNetworksStore().prefixFor(ctx.networkId);
    // Halfop and up moderate; without halfops that rounds up to op.
    if (!isSelf && channel && hasRankAtLeast(selfModes, prefix, 'h')) {
      const networkId = ctx.networkId;
      const targetModes = modesOf(member);
      const ch = channel;
      // issuingTarget routes a refusal that names no channel to this one (#816).
      const send = (l: string) =>
        socketSend({ type: 'raw', networkId, issuingTarget: ch, line: l });

      items.push({ divider: true });

      // Op management starts at op: the server usually bounces a halfop's +o.
      const hasMode = (letter: string) => prefix.some((p) => p.mode === letter);
      if (hasMode('o') && hasRankAtLeast(selfModes, prefix, 'o')) {
        const opped = targetModes.includes('o');
        items.push({
          label: opped ? 'Take Op' : 'Give Op',
          icon: ShieldHalfIcon,
          onClick: () => send(`MODE ${ch} ${opped ? '-' : '+'}o ${nick}`),
        });
      }

      const voiced = targetModes.includes('v');
      if (hasMode('v')) {
        items.push({
          label: voiced ? 'Remove Voice' : 'Give Voice',
          icon: voiced ? MicOffIcon : MicIcon,
          onClick: () => send(`MODE ${ch} ${voiced ? '-' : '+'}v ${nick}`),
        });
      }

      items.push({
        label: 'Kick…',
        icon: UserXIcon,
        onClick: () => {
          const reason = promptKickReason();
          if (reason === null) return;
          send(kickLine(ch, nick, reason));
        },
      });

      items.push({
        label: 'Ban',
        icon: GavelIcon,
        onClick: () => send(`MODE ${ch} +b ${maskFor(member)}`),
      });

      items.push({
        label: 'Kick + Ban…',
        icon: UserLockIcon,
        onClick: () => {
          const reason = promptKickReason();
          if (reason === null) return;
          // Ban before kick so the target can't rejoin in the gap.
          send(`MODE ${ch} +b ${maskFor(member)}`);
          send(kickLine(ch, nick, reason));
        },
      });
    }

    return items;
  }

  // triggerEl makes a second click on the same element toggle the menu
  // closed. Omit it for right-click, which repositions.
  function openMenuFor(
    member: MemberLike | string | null | undefined,
    ctx: MemberContext | null | undefined,
    x: number,
    y: number,
    triggerEl: Element | null = null,
  ): void {
    const items = buildItems(member, ctx);
    if (items.length === 0) return;
    menu.open(items, x, y, triggerEl);
  }

  // Passing buttonEl stops a re-click from closing through the click-outside
  // listener and reopening from the button's handler in one gesture.
  function openMenuFromButton(
    member: MemberLike | string | null | undefined,
    ctx: MemberContext | null | undefined,
    buttonEl: Element | null,
  ): void {
    if (!buttonEl) return;
    const items = buildItems(member, ctx);
    if (items.length === 0) return;
    const rect = buttonEl.getBoundingClientRect();
    menu.open(items, rect.left, rect.bottom + 2, buttonEl);
  }

  return { buildItems, openMenuFor, openMenuFromButton };
}
