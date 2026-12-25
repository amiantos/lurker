// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { ComputedRef, Ref } from 'vue';
import {
  tagSupport,
  useNetworksStore,
  type ClientCertDigest,
  type ClientCertInfo,
  type Network,
} from '../stores/networks.js';
import { SYSTEM_KEY } from '../lib/virtualBuffers.js';
import { helpLines, resolveVerb } from '../lib/commands/registry.js';
import { parseNetworkCommand } from '../lib/commands/network.js';
import { splitSetArgs, coerceSettingValue, formatSettingValue } from '../lib/commands/settings.js';
import { parseRelayCommand } from '../lib/commands/relay.js';
import { parseCategoryCommand, splitMoveArgs } from '../lib/commands/category.js';
import { parseDccCommand } from '../lib/commands/dcc.js';
import { parseXdccCommand } from '../lib/commands/xdcc.js';
import { isXdccPlaceholder } from '../../../shared/xdcc.js';
import { jitsiRoomUrl } from '../../../shared/jitsi.js';
import { bufferPeer } from '../lib/commands/ping.js';
import { parseExportScope, type ExportScope } from '../lib/commands/export.js';
import { parseFishCommand, withoutFishKey } from '../lib/commands/fish.js';
import { isMergeable } from '../lib/mergeBuffers.js';
import { useMergeBuffersStore } from '../stores/mergeBuffers.js';
import {
  downloadExport,
  logExportSettled,
  startLogExport,
  type LogExportRequest,
} from '../lib/logExport.js';
import { parseRename } from '../lib/commands/rename.js';
import {
  ownMetadataRefusal,
  parseAvatarCommand,
  parseColorCommand,
  parseDisplayNameCommand,
  parseMetadataCommand,
  parseTzCommand,
} from '../lib/commands/metadata.js';
import { parseNickMetaCommand } from '../lib/commands/nickMetadata.js';
import { useNickMetadataStore } from '../stores/nickMetadata.js';
import { METADATA_COLOR_KEY, normalizeMetadataColor } from '../../../shared/metadataKeys.js';
import { parseAvatarsCommand } from '../lib/commands/avatars.js';
import { useAvatarSetsStore } from '../stores/avatarSets.js';
import { parseThemeCommand } from '../lib/commands/theme.js';
import { parseSheepCommand, SHEEP_USAGE_LINES } from '../lib/commands/sheep.js';
import { useSheepStore } from '../stores/sheep.js';
import { useThemesStore } from '../stores/themes.js';
import { foldThemeName, themeNameError, type ThemePreset } from '../../../shared/themePresets.js';
import { formatColumns } from '../lib/commands/output.js';
import { api } from '../api.js';
import {
  REGISTRY,
  getOption,
  optionVisible,
  CATEGORIES,
  COMMAND_CATEGORY_HOME,
} from '../utils/settingsRegistry.js';
import type { SettingOption } from '../../../shared/settingsRegistry.js';
import { useConfigStore } from '../stores/config.js';
import { bufferKey, ignoresClear, useBuffersStore, type BufferMessage } from '../stores/buffers.js';
import { orderByTime } from '../lib/messageOrder.js';
import { useReactionsStore } from '../stores/reactions.js';
import { useRedactionsStore } from '../stores/redactions.js';
import type { PendingReply } from '../stores/replies.js';
import { formatBytes } from '../utils/formatBytes.js';
import { MAX_REACTION_GRAPHEMES, isValidReactionValue } from '../../../shared/reactions.js';
import { useSettingsStore } from '../stores/settings.js';
import {
  ACTIVE_STATES,
  useDccStore,
  describePacks,
  findDccFile,
  percentReceived,
  samePeer,
  type DccFile,
  type DccTransfer,
} from '../stores/dcc.js';
import { useIgnoresStore, type IgnoreEntry } from '../stores/ignores.js';
import { useRelayBotsStore } from '../stores/relayBots.js';
import { useCategoriesStore, CATEGORY_NAME_MAX } from '../stores/categories.js';
import { useHighlightRulesStore, type HighlightRule } from '../stores/highlightRules.js';
import { useAliasesStore } from '../stores/aliases.js';
import {
  MAX_ALIAS_COMMANDS,
  MAX_ALIAS_DEPTH,
  resolveAliases,
  type AliasContext,
} from '../../../shared/aliases.js';
import { aliasListLines, parseAliasArgs } from '../lib/commands/alias.js';
import { ensureChannelPrefix, isChannelTarget } from '../../../shared/channels.js';
import { statusmsgChannel } from '../utils/memberPrefix.js';
import { batchModeLines, DEFAULT_MAX_MODES } from '../../../shared/channelModes.js';
import { parseIgnoreArgs } from '../../../shared/parseIgnore.js';
import { parseHighlightArgs } from '../../../shared/parseHighlight.js';
import { highlightRuleDetailParts } from '../utils/highlightFormat.js';
import { joinMeta } from '../utils/metaLine.js';
import { userDate, userDateTime } from '../utils/userClock.js';
import { useWhoisStore } from '../stores/whois.js';
import { useChanlistStore } from '../stores/chanlist.js';
import { useChannelListModal } from './useChannelListModal.js';
import { useChannelModal } from './useChannelModal.js';
import { socketSend, socketSendWithAck, type AckResult } from './useSocket.js';
import type { MarkupLevel } from '../../../shared/formatMarkup.js';
import { parseAwayFlag } from '../utils/awayFlag.js';
import { reactionFromInput } from '../utils/emojiShortcodes.js';
import type { NickColorsAPI } from './useNickColors.js';

export const COMMANDS_SEEN_SETTING = 'hints.commands_seen';

export type TakenReply = { key: string; reply: PendingReply };

/** What the slash commands need of the composer they are typed in. */
export interface SlashCommandHost {
  isServer: ComputedRef<boolean | undefined>;
  themeImportInputEl: Ref<HTMLInputElement | null>;
  nickColors: NickColorsAPI;
  toastSendFailure(error: string, body: string): void;
  takeReply(): TakenReply | null;
  giveBackReply(taken: TakenReply | null): void;
  shrugBody(text: string): string;
  /** The `text` and `markup` of a chat send's frame. */
  asked(text: string, level?: MarkupLevel): { text: string; markup?: MarkupLevel };
  /** What input history keeps in place of the line being run. */
  setHistoryKeeps(line: string | null): void;
  /** Where `/theme import` answers once a file is chosen. */
  setThemeImportReply(reply: ((msg: string) => void) | null): void;
}

/** The composer's slash commands: `handleCommand` runs a typed line, and the
 *  rest is what the composer reads back about it. */
export function useSlashCommands(host: SlashCommandHost) {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  const reactions = useReactionsStore();
  const redactions = useRedactionsStore();
  const settings = useSettingsStore();
  const config = useConfigStore();
  const dcc = useDccStore();
  const ignores = useIgnoresStore();
  const relayBots = useRelayBotsStore();
  const categories = useCategoriesStore();
  const highlightRules = useHighlightRulesStore();
  const aliases = useAliasesStore();
  const chanlist = useChanlistStore();
  const nickMetadata = useNickMetadataStore();
  const channelListModal = useChannelListModal();
  const channelModal = useChannelModal();
  const {
    isServer,
    themeImportInputEl,
    nickColors,
    toastSendFailure,
    takeReply,
    giveBackReply,
    shrugBody,
    asked,
  } = host;

  // The ignore rules visible from this network, in /ignore-listing order: globals
  // first (scope null), then this network's own (scope = networkId). The index a
  // user sees in /ignore maps 1:1 to this array, so /unignore <n> resolves the
  // right rule and its scope.
  function combinedIgnores(
    networkId: number | null,
  ): { entry: IgnoreEntry; scope: number | null }[] {
    const globals = ignores.global.map((entry) => ({ entry, scope: null as number | null }));
    // The app-scoped system buffer has no network, so only global rules are
    // visible there.
    if (networkId == null) return globals;
    const own = ignores
      .masksFor(networkId)
      .map((entry) => ({ entry, scope: networkId as number | null }));
    return [...globals, ...own];
  }

  // Highlight rules visible from this network, in /highlight-listing order: globals
  // first (scope null), then this network's own (scope = networkId). Mirrors
  // combinedIgnores so /unhighlight <n> maps 1:1 to the listed index. Auto-managed
  // (network-nick) rules are network-scoped, so they appear in the own section.
  function combinedHighlights(
    networkId: number | null,
  ): { entry: HighlightRule; scope: number | null }[] {
    const globals = highlightRules.rules
      .filter((r) => r.networkIds.length === 0)
      .map((entry) => ({ entry, scope: null as number | null }));
    if (networkId == null) return globals;
    const own = highlightRules.rules
      .filter((r) => r.networkIds.includes(networkId))
      .map((entry) => ({ entry, scope: networkId as number | null }));
    return [...globals, ...own];
  }

  // Drop a synthetic, non-persisted info line into the current buffer so the
  // user sees the output of client-resolved commands like /commands or argument
  // validation errors. id-less so pushMessage's replay guard doesn't trip.
  // networkId null targets the app-scoped system buffer (issue #355).
  function localInfo(networkId: number | null, target: string, lineText: string): void {
    buffers.pushMessage({
      networkId,
      target,
      type: 'motd',
      text: lineText,
      time: new Date().toISOString(),
    });
  }

  // `/export` (#1335): ask the server for the logs, say so here, and hand the
  // zip to the browser when it is built. The build can take minutes on a large
  // history; it also waits in Settings › Data, which is where a tab that was
  // reloaded meanwhile finds it.
  async function exportLogs(
    scope: ExportScope,
    networkId: number | null,
    target: string,
  ): Promise<void> {
    const say = (line: string) => localInfo(networkId, target, line);
    let request: LogExportRequest;
    if (scope === 'all') {
      request = { scope };
    } else if (!networkId) {
      // The system buffer: no network, and not chat.
      say('export: nothing to export here. /export all takes every network.');
      return;
    } else if (scope === 'network') {
      request = { scope, networkId };
    } else {
      const buf = buffers.byKey(bufferKey(networkId, target)) as { id?: number } | null;
      if (buf?.id == null) {
        say('export: nothing to export in this buffer');
        return;
      }
      request = { scope, bufferId: buf.id };
    }
    try {
      const started = await startLogExport(request);
      if ('empty' in started) {
        say('export: nothing to export');
        return;
      }
      if ('busy' in started) {
        say(`export: still preparing ${started.busy.scopeLabel ?? 'another export'}`);
        return;
      }
      const label = started.job.scopeLabel ?? 'logs';
      say(`export: preparing ${label}…`);
      const ended = await logExportSettled(started.job.id);
      if (ended.id !== started.job.id) return;
      if (ended.status === 'error') {
        say(`export: failed: ${ended.error || 'unknown error'}`);
        return;
      }
      say(
        `export: ${label} ready (${formatBytes(ended.byteSize || 0)}), kept 7 days in Settings › Data`,
      );
      downloadExport(ended.id);
    } catch (e) {
      say(`export: ${(e as Error).message || 'could not start'}`);
    }
  }

  // "*zzz*  [global]  NICKS  #chan  [except]" — the rule's dimensions, no index.
  // `global` tags rules that apply on every network (vs. this network's own).
  function summarizeIgnoreEntry(entry: IgnoreEntry, global = false): string {
    const parts: string[] = [entry.mask ?? '*'];
    if (global) parts.push('[global]');
    if (entry.levels?.length) parts.push(entry.levels.join(','));
    if (entry.channels?.length) parts.push(entry.channels.join(','));
    if (entry.pattern) {
      parts.push(entry.patternKind === 'regex' ? `/${entry.pattern}/` : `"${entry.pattern}"`);
    }
    if (entry.isExcept) parts.push('[except]');
    if (entry.expiresAt)
      parts.push(`(expires ${userDateTime(entry.expiresAt) || entry.expiresAt})`);
    return parts.join('  ');
  }

  // One indexed line for the /ignore listing: "  2. *zzz*  [global]  NICKS  #chan".
  function formatIgnoreEntry(entry: IgnoreEntry, idx: number, global = false): string {
    return `  ${idx}. ${summarizeIgnoreEntry(entry, global)}`;
  }

  // "QUACK! | whole word | #chan" — a highlight rule's dimensions, no index. The
  // subject (mask/pattern) and scope are framed here; the secondary descriptors
  // come from the shared formatter the settings pane also uses.
  function summarizeHighlightEntry(entry: HighlightRule, global = false): string {
    const subject = entry.mask ? `${entry.mask} (mask)` : (entry.pattern ?? '*');
    const parts = [subject];
    if (global) parts.push('global');
    parts.push(...highlightRuleDetailParts(entry));
    return joinMeta(parts);
  }

  // One indexed line for the /highlight listing.
  function formatHighlightEntry(entry: HighlightRule, idx: number, global = false): string {
    return `  ${idx}. ${summarizeHighlightEntry(entry, global)}`;
  }

  /**
   * Whether a COMMAND ARGUMENT names a channel — `/part &local`, `/kick &local bob`.
   *
   * ⚠ Distinct from the completion sigil tests further up this file, which stay `#`-only on
   * purpose: those ask "did the user type a `#`" about text being edited, and widening them would
   * pop a channel picker on any `+` in ordinary prose. This one asks "is this token a channel
   * name", which is the shared question.
   */
  function isChannelArg(t: string | undefined): boolean {
    return isChannelTarget(t);
  }

  /**
   * The same question for commands whose first argument may instead be FREE TEXT — `/part [reason]`,
   * `/topic [text]`.
   *
   * ⚠⚠ These cannot use the plain prefix test, and the reason is the mirror of why widening was
   * right everywhere else. `#` is effectively never how a sentence starts, so reading a leading `#`
   * as "this is a channel" is safe; `+` and `!` absolutely are — `/part +brb` would part a channel
   * named `+brb` instead of leaving the current one with reason "+brb", and `/topic !!! maintenance
   * !!!` would set the topic of a channel called `!!!`. Both fail silently and do the wrong thing.
   *
   * So: `#` always addresses a channel (unambiguous, and the long-standing behaviour), and the
   * other three prefixes only do so when they name a channel this network actually has open. That
   * keeps `/part &local` working where `&local` exists, without letting punctuation-led prose
   * hijack the argument.
   */
  function isChannelArgAmbiguous(t: string | undefined, networkId: number | null): boolean {
    if (!t) return false;
    if (t.startsWith('#')) return true;
    if (!isChannelTarget(t)) return false;
    return !!buffers.findByTarget(networkId, t);
  }

  // Shared builder for the op/voice/ban-family MODE shortcuts (/op, /voice, /ban,
  // …). The channel defaults to the current buffer; an explicit #chan may lead
  // the args (so `/op #other alice` works from anywhere). Each nick/mask consumes
  // one mode letter, so `/op a b` → `MODE #c +oo a b`, split into as many lines
  // as the network's MODES allows (3 before its 005 has arrived). Bare nicks
  // passed to +b/+q are left verbatim — ircds auto-complete them to `nick!*@*`.
  function modeShortcut(
    networkId: number,
    target: string,
    rest: string[],
    sign: '+' | '-',
    letter: string,
    usage: string,
    line: string,
  ): boolean {
    let channel = isChannelTarget(target) ? target : null;
    // A completed nick leaves a space after it, which is not one more nick:
    // `/op alice ` ops alice, once.
    let args = rest.filter(Boolean);
    if (isChannelArg(args[0])) {
      channel = args[0];
      args = args.slice(1);
    }
    if (!channel) {
      localInfo(networkId, target, `${usage} — no channel context`);
      return true;
    }
    if (!args.length) {
      localInfo(networkId, target, usage);
      return true;
    }
    const spec = networks.states[networkId]?.modeSpec;
    const lines = batchModeLines(
      channel,
      args.map((param) => ({ sign, letter, param })),
      spec ? spec.maxModes : DEFAULT_MAX_MODES,
    );
    // Stop at the first line the socket refuses; its toast covers the rest.
    return lines.every((l) => sendRaw(networkId, target, l, line));
  }

  // /quiet and /unquiet speak solanum's +q quiet LIST. On InspIRCd and Unreal +q
  // is the owner rank, so `/quiet bob` would try to make bob an owner — refuse
  // unless the network lists q among its list modes. Before the network's 005
  // has arrived there's nothing to check against, so the command goes through.
  function quietUnavailable(networkId: number, target: string): boolean {
    const spec = networks.states[networkId]?.modeSpec;
    if (!spec || spec.list.includes('q')) return false;
    localInfo(networkId, target, 'this network has no +q quiet list');
    return true;
  }

  function randomRoomId(): string {
    const buf = new Uint8Array(6);
    crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // /react <emoji|:shortcode:|text> — react to the most recent line someone else
  // said in this buffer (the picker on a line's React action reaches any other).
  // Only lines the server gave a msgid can be reacted to; an encrypted one can't.
  // "Most recent" is the last one the list SHOWS, for both commands
  // (lastShownLine).
  // /delete [reason] — ask the network to delete the most recent line you said
  // here (#1013). Nothing happens locally: the network's REDACT blanks the line
  // when it comes back, and a refusal lands here as an error line. No confirm —
  // typing the command is the ask; the menu's Delete confirms because a tap is
  // not.
  // The last stored line of speech in a buffer that the message list shows and
  // `want` accepts. "Last" and "shows" are the list's (MessageList renderRows),
  // not the store's:
  //   - order is by time (orderByTime): a line fetched after the fact holds a
  //     newer id than the lines shown under it (#1290);
  //   - a line above the /clear marker and one an ignore rule hides are in
  //     the store and not on screen, and a command typed at the screen must
  //     not land on one.
  // ⚠ A hard hide added to renderRows belongs here too.
  function lastShownLine(
    networkId: number,
    target: string,
    want: (m: BufferMessage) => boolean,
  ): BufferMessage | undefined {
    const buf = buffers.findByTarget(networkId, target);
    if (!buf) return undefined;
    const clearedBeforeId = ignoresClear(buf) ? 0 : buf.clearedBeforeId || 0;
    const isDm = !isChannelTarget(target) && !target.startsWith(':server:');
    const messages = orderByTime(buf.messages);
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.id == null) continue;
      if (m.type !== 'message' && m.type !== 'action' && m.type !== 'notice') continue;
      if (!want(m)) continue;
      if (clearedBeforeId > 0 && Number(m.id) <= clearedBeforeId) continue;
      // BufferMessage carries these as extra fields; the list reads them the
      // same way (its ChatMessage cast).
      const row = m as BufferMessage & {
        userhost?: string | null;
        text?: string;
      };
      if (!m.self && m.nick) {
        const verdict = ignores.evaluate(networkId, {
          nick: m.nick,
          userhost: row.userhost ?? null,
          target,
          text: row.text ?? '',
          type: m.type,
          isDm,
        });
        if (verdict.hide) continue;
      }
      return m;
    }
    return undefined;
  }

  // Scrolled back past the ring (#1711), the newest lines aren't held, and the
  // last one that is would be some old line. Say so; the command itself brings
  // the newest back (commitInput), so a second go finds the right one.
  function newestNotHeld(networkId: number, target: string): boolean {
    if (!buffers.findByTarget(networkId, target)?.pagedAway) return false;
    localInfo(
      networkId,
      target,
      "you were scrolled back, so the newest lines weren't loaded. Try again",
    );
    return true;
  }

  function runDelete(argLine: string, networkId: number, target: string, line: string): boolean {
    if (!tagSupport(networks.states[networkId]).redact) {
      localInfo(networkId, target, "this network can't delete messages");
      return true;
    }
    if (newestNotHeld(networkId, target)) return true;
    const own = lastShownLine(networkId, target, (m) => !!m.self && !redactions.get(m));
    if (!own) {
      localInfo(networkId, target, 'nothing of yours here to delete');
      return true;
    }
    if (!own.msgid) {
      localInfo(networkId, target, "can't delete that line (no message id)");
      return true;
    }
    const reason = argLine.trim();
    return sendOrToast(
      { type: 'redact', messageId: Number(own.id), ...(reason ? { reason } : {}) },
      line,
    );
  }

  function runReact(argLine: string, networkId: number, target: string, line: string): boolean {
    const raw = argLine.trim();
    if (!raw) {
      localInfo(networkId, target, 'usage: /react <emoji|text> — e.g. /react 👍 or /react :tada:');
      return true;
    }
    const value = reactionFromInput(raw);
    if (!isValidReactionValue(value)) {
      localInfo(
        networkId,
        target,
        `a reaction can be at most ${MAX_REACTION_GRAPHEMES} characters`,
      );
      return true;
    }
    if (!tagSupport(networks.states[networkId]).react) {
      localInfo(networkId, target, "this network can't carry reactions right now");
      return true;
    }
    if (newestNotHeld(networkId, target)) return true;
    // The last line someone else said — and if THAT one can't take a reaction,
    // say why rather than quietly reaching back to an older line the user never
    // meant (an e2e run, a trailing notice, a line with no msgid).
    const parent = lastShownLine(networkId, target, (m) => !m.self);
    if (!parent) {
      localInfo(networkId, target, 'nothing here to react to');
      return true;
    }
    const refusal =
      parent.type === 'notice'
        ? "can't react to a notice"
        : redactions.get(parent)
          ? "can't react to a deleted message"
          : parent.e2e
            ? "can't react to an encrypted line"
            : !parent.msgid
              ? "can't react to that line (no message id)"
              : null;
    if (refusal) {
      localInfo(networkId, target, refusal);
      return true;
    }
    const mine = reactions.groupsFor(parent.id).some((g) => g.mine && g.value === value);
    if (mine) {
      localInfo(networkId, target, `you already reacted ${value} to ${parent.nick ?? 'that'}`);
      return true;
    }
    return sendOrToast({ type: 'react', messageId: Number(parent.id), value, remove: false }, line);
  }

  // Best-effort send for control commands (/join, /raw, /away, ...). Returns
  // false if the socket isn't open — so the caller can keep the typed text in
  // the input rather than silently swallowing it.
  function sendOrToast(payload: Record<string, unknown>, body: string): boolean {
    const ok = socketSend(payload);
    if (!ok) toastSendFailure('disconnected', body);
    return ok;
  }

  // A raw IRC line, with the buffer it was typed in: the server says an error
  // that names no channel or nick there, where the user is looking (#816).
  function sendRaw(networkId: number, target: string, ircLine: string, typed: string): boolean {
    return sendOrToast({ type: 'raw', networkId, issuingTarget: target, line: ircLine }, typed);
  }

  // ACK-tracked send used by anything that puts a visible message into a
  // channel/DM (/me, /msg <body>, /jitsi). Same shape as the main submit path:
  // returns false synchronously if the socket is closed; otherwise kicks off
  // the await and toasts asynchronously on a non-ok ACK.
  // How many chat messages slash commands have put on the wire this session.
  // Read as a before/after pair around handleCommand (see submit) to answer "did
  // that command actually say something?", which decides whether the scroll rule
  // treats it as a send or as a command (#628).
  //
  // Counted here, at the one seam every message-shaped command goes through,
  // rather than by re-reading the verb: /me, /slap, /shrug, /jitsi, /talk, /msg
  // and /query all say something, and a list of them maintained anywhere else is
  // a list that goes stale the first time somebody adds the eighth. A counter
  // rather than a flag so the reader owns the whole question — take a reading,
  // run the command, compare — with no reset for a future call site to forget or
  // to sequence wrongly against the read.
  let chatMessagesSent = 0;

  // The ACK of each command that put something on the wire, plus the buffer it
  // was TYPED IN and the line as typed. One per typed line, unless the line was an
  // alias (#276) that says several things. submit() picks these up AFTER commitInput.
  //
  // ⚠⚠ Handed up rather than restored inside ackedSend, and the ordering is the
  // reason. submit does `await handleCommand(...)` — one microtask — and only then
  // calls commitInput to clear the composer. An ACK that resolves inside that
  // window would be restored and then immediately cleared again. A real socket
  // can't answer that fast, but "correct because the network is slow" is not an
  // invariant worth shipping.
  interface CommandAck {
    promise: Promise<AckResult>;
    origin: CommandOrigin;
  }
  // `reply`: the pending reply (#993) the command's line was sent as — a /me —
  // given back with the text if the send fails.
  interface CommandOrigin {
    networkId: number;
    target: string;
    line: string;
    reply?: TakenReply | null;
    /** An alias (#276) ran other commands beside this one, which no ACK answers for. */
    partial?: boolean;
  }
  let pendingCommandAcks: CommandAck[] = [];

  // The alias line being run, while one is: what a failed send hands back is what
  // was typed (`/greet bob`), not the command it came to (`/me waves at bob`).
  let typedAliasLine: string | null = null;

  // Read-and-clear. A function rather than a bare read because TypeScript narrows
  // the module-level `let` to `[]` at the reset in submit() and doesn't widen it
  // back across the `await handleCommand(...)` that fills it in.
  function takeCommandAcks(): CommandAck[] {
    const acks = pendingCommandAcks;
    pendingCommandAcks = [];
    return acks;
  }

  // `origin` is the buffer the command was TYPED IN plus the line as typed, so a
  // failure can hand the whole thing back — `/notice bob hi`, not the bare `hi`
  // that `body` carries. Not the payload's target: `/notice bob …` is addressed to
  // bob but was written in #chan, and #chan is where the text belongs.
  function ackedSend(
    payload: Record<string, unknown>,
    body: string,
    origin?: CommandOrigin,
  ): boolean {
    const pending = socketSendWithAck(payload);
    if (!pending) {
      toastSendFailure('disconnected', body);
      return false;
    }
    // 'notice' is deliberately not counted: it's addressed to someone else and
    // puts nothing in the buffer the command was run from.
    if (payload.type === 'send' || payload.type === 'action') chatMessagesSent += 1;
    const settled = pending.then((result) => {
      if (!result.ok) toastSendFailure(result.error ?? 'unknown', body);
      return result;
    });
    if (origin) {
      pendingCommandAcks.push({
        promise: settled,
        origin: typedAliasLine == null ? origin : { ...origin, line: typedAliasLine },
      });
    }
    return true;
  }

  // /ignore and /unignore operate on the per-user ignore list (global by default;
  // `-network` scopes to the active network), so they're network-agnostic and run
  // from the system buffer too — networkId is null there.
  // /relay (#277) — mark, unmark, or list relay/bridge bots on this network. The
  // store writes go over WS and echo back through `relay-bot-updated`, so the
  // confirmation here is optimistic-but-authoritative just like /ignore.
  // /category (#1531): make, rename, delete and order custom categories, and
  // file buffers in them. Every change goes over WS and comes back as
  // `categories-changed`, so what is said here is said on the strength of the
  // store as it stands: a name already taken or not found is caught before
  // anything is sent. Returns false when nothing went out, so the line stays.
  function runCategory(argLine: string, networkId: number | null, target: string): boolean {
    const cmd = parseCategoryCommand(argLine);
    const reply = (msg: string) => localInfo(networkId, target, msg);
    const fail = (msg: string) => (reply(`/category: ${msg}`), true);
    const sent = (ok: boolean, msg: string): boolean => {
      reply(ok ? msg : '/category: not connected to the server, nothing changed.');
      return ok;
    };
    const named = (name: string) => categories.byName(name);
    const missing = (name: string) => fail(`no category named "${name}". /category list`);
    // The buffer a subcommand acts on: the one named, on this network, or the
    // one the command was typed in. A string is why there isn't one.
    const bufferFor = (name: string | null): { networkId: number; target: string } | string => {
      if (networkId == null) return 'run this from a buffer on the network, not here.';
      if (name == null) {
        return target.startsWith(':')
          ? 'a server buffer stays with its network. Name a channel or a DM.'
          : { networkId, target };
      }
      const buf = buffers.findByTarget(networkId, name);
      if (!buf || buf.target.startsWith(':'))
        return `no open buffer named ${name} on this network.`;
      return { networkId, target: buf.target };
    };

    if (cmd.kind === 'error') return fail(cmd.message);

    if (cmd.kind === 'list') {
      if (!categories.categories.length) {
        reply('no categories yet. /category add <name>');
        return true;
      }
      reply(`categories (${categories.categories.length}):`);
      for (const c of categories.categories) {
        const rows = c.buffers.map((b) => b.target).join(', ');
        reply(`  ${c.name}${c.collapsed ? ' (folded)' : ''}${rows ? `  — ${rows}` : ''}`);
      }
      return true;
    }

    if (cmd.kind === 'add' || cmd.kind === 'rename') {
      const name = cmd.kind === 'add' ? cmd.name : cmd.to;
      if (name.length > CATEGORY_NAME_MAX) {
        return fail(`a name is ${CATEGORY_NAME_MAX} characters at most.`);
      }
      const taken = named(name);
      if (cmd.kind === 'add') {
        if (taken) return fail(`there is already a category named "${taken.name}".`);
        return sent(categories.create(name), `added category ${name}.`);
      }
      const from = named(cmd.name);
      if (!from) return missing(cmd.name);
      // Its own name in another case is a rename; another's name is taken.
      if (taken && taken.id !== from.id) {
        return fail(`there is already a category named "${taken.name}".`);
      }
      return sent(categories.rename(from.id, name), `renamed ${from.name} to ${name}.`);
    }

    if (cmd.kind === 'remove') {
      const category = named(cmd.name);
      if (!category) return missing(cmd.name);
      const n = category.buffers.length;
      const back = n
        ? ` Its ${n === 1 ? 'buffer is' : `${n} buffers are`} back under ${n === 1 ? 'its network' : 'their networks'}.`
        : '';
      return sent(categories.remove(category.id), `removed category ${category.name}.${back}`);
    }

    if (cmd.kind === 'order') {
      const category = named(cmd.name);
      if (!category) return missing(cmd.name);
      const ids = categories.categories.map((c) => c.id).filter((id) => id !== category.id);
      const at = Math.min(cmd.position, ids.length + 1);
      ids.splice(at - 1, 0, category.id);
      return sent(categories.reorder(ids), `moved ${category.name} to position ${at}.`);
    }

    if (cmd.kind === 'move') {
      const { buffer, category: name } = splitMoveArgs(cmd.words, (n) => !!named(n));
      const category = named(name);
      if (!category) return fail(`no category named "${name}". /category add ${name}`);
      const buf = bufferFor(buffer);
      if (typeof buf === 'string') return fail(buf);
      if (categories.categoryOf(buf.networkId, buf.target)?.id === category.id) {
        return fail(`${buf.target} is already in ${category.name}.`);
      }
      return sent(
        categories.place(buf.networkId, buf.target, category.id),
        `moved ${buf.target} to ${category.name}.`,
      );
    }

    const buf = bufferFor(cmd.buffer);
    if (typeof buf === 'string') return fail(buf);
    const from = categories.categoryOf(buf.networkId, buf.target);
    if (!from) return fail(`${buf.target} is not in a category.`);
    return sent(
      categories.place(buf.networkId, buf.target, null),
      `took ${buf.target} out of ${from.name}.`,
    );
  }

  // Returned as unhandled, so the typed line stays in the input.
  const RELAY_NOT_SENT = '/relay: not connected to the server, nothing changed.';
  function runRelay(argLine: string, networkId: number, target: string): boolean {
    const cmd = parseRelayCommand(argLine);
    if (cmd.kind === 'error') {
      localInfo(networkId, target, `/relay: ${cmd.message}`);
      return true;
    }
    if (cmd.kind === 'list') {
      const list = relayBots.listForNetwork(networkId);
      if (!list.length) {
        localInfo(networkId, target, 'no relay bots marked on this network. /relay add <nick>');
        return true;
      }
      localInfo(networkId, target, `relay bots (${list.length}):`);
      for (const { nick, pattern, source } of list) {
        const detail = [source && `source: ${source}`, pattern].filter(Boolean).join('  ·  ');
        localInfo(networkId, target, `  ${nick}${detail ? `  — ${detail}` : ''}`);
      }
      return true;
    }
    if (cmd.kind === 'add') {
      if (!relayBots.setRelay(networkId, cmd.nick, true, cmd.pattern, cmd.source)) {
        localInfo(networkId, target, RELAY_NOT_SENT);
        return false;
      }
      const detail = [
        cmd.source && `source: ${cmd.source}`,
        cmd.pattern && `pattern: ${cmd.pattern}`,
      ]
        .filter(Boolean)
        .join(', ');
      localInfo(
        networkId,
        target,
        `marked ${cmd.nick} as a relay bot${detail ? ` (${detail})` : ''}.`,
      );
      return true;
    }
    if (!relayBots.setRelay(networkId, cmd.nick, false)) {
      localInfo(networkId, target, RELAY_NOT_SENT);
      return false;
    }
    localInfo(networkId, target, `unmarked ${cmd.nick} as a relay bot.`);
    return true;
  }

  // /dcc (#270) — the slash-command surface over the DCC download manager. `list`
  // opens the DCC window and echoes the current transfers into the buffer
  // (slash-command-first: the GUI is a view over the same core); accept/reject/
  // cancel act on one transfer by id and report the resulting state. User-wide, so
  // networkId may be null (running from the system buffer). The store writes go
  // over REST and the authoritative row echoes back through both the response and
  // the live `dcc-transfer` frame, so the output here is settled, not optimistic.
  async function runDcc(argLine: string, networkId: number | null, target: string): Promise<void> {
    const cmd = parseDccCommand(argLine);
    if (cmd.kind === 'error') {
      localInfo(networkId, target, `/dcc: ${cmd.message}`);
      return;
    }
    if (cmd.kind === 'files') {
      dcc.open();
      try {
        const files = await dcc.loadFiles();
        if (!files.length) {
          localInfo(networkId, target, 'no DCC files.');
          return;
        }
        localInfo(networkId, target, `files (${files.length}):`);
        for (const line of formatColumns(files.map(dccFileRow))) {
          localInfo(networkId, target, `  ${line}`);
        }
      } catch (e: any) {
        localInfo(networkId, target, `/dcc: ${e?.message || 'failed to load'}`);
      }
      return;
    }
    if (cmd.kind === 'list') {
      dcc.open();
      try {
        const rows = await dcc.load();
        if (!rows.length) {
          localInfo(networkId, target, 'no DCC transfers.');
          return;
        }
        localInfo(networkId, target, `transfers (${rows.length}):`);
        for (const line of formatColumns(rows.map(dccListRow))) {
          localInfo(networkId, target, `  ${line}`);
        }
      } catch (e: any) {
        localInfo(networkId, target, `/dcc: ${e?.message || 'failed to load'}`);
      }
      return;
    }
    // Send rides a network's connection, like chat below (#1086).
    if (cmd.kind === 'send') {
      if (networkId == null) {
        localInfo(networkId, target, '/dcc send: run this from a network buffer');
        return;
      }
      // Without -passive, the server still makes it passive when it can't listen
      // (#1154).
      const { passive, secure } = cmd;
      if (cmd.file === null) {
        dcc.openToSend({ networkId, nick: cmd.nick, passive, secure });
        localInfo(
          networkId,
          target,
          `/dcc send: pick a file to send to ${cmd.nick}, or upload one`,
        );
        return;
      }
      try {
        const f = findDccFile(await dcc.loadFiles(), cmd.file);
        if (!f) {
          localInfo(networkId, target, `/dcc send: no file "${cmd.file}" — see /dcc files`);
          return;
        }
        await dcc.sendFile(networkId, cmd.nick, f.id, passive, secure);
        localInfo(networkId, target, `/dcc send: offered "${f.name}" to ${cmd.nick}`);
      } catch (e: any) {
        localInfo(networkId, target, `/dcc send: ${e?.message || 'failed'}`);
      }
      return;
    }
    // ⚠ chat verbs ride a specific network's connection, so they cannot run from
    // the network-agnostic system buffer the way the transfer verbs can. Refuse
    // with a hint rather than POSTing a null networkId.
    if (cmd.kind === 'chat' || cmd.kind === 'chatClose') {
      if (networkId == null) {
        localInfo(
          networkId,
          target,
          `/dcc ${cmd.kind === 'chat' ? 'chat' : 'close'}: run this from a network buffer`,
        );
        return;
      }
      if (cmd.kind === 'chat') {
        try {
          await dcc.openChat(networkId, cmd.nick, cmd.passive, cmd.secure);
          // The `=nick` buffer materializes from the server's first notice, so
          // activate by target — it may not exist locally for another tick.
          buffers.activate(networkId, `=${cmd.nick}`);
        } catch (e: any) {
          localInfo(networkId, target, `/dcc chat: ${e?.message || 'failed'}`);
        }
        return;
      }
      try {
        await dcc.closeChat(networkId, cmd.nick);
      } catch (e: any) {
        localInfo(networkId, target, `/dcc close: ${e?.message || 'failed'}`);
      }
      return;
    }
    if (cmd.kind === 'delete') {
      try {
        const t = await dcc.deleteFile(cmd.id);
        localInfo(networkId, target, `/dcc delete: #${cmd.id} ${t?.filename ?? ''} — file deleted`);
      } catch (e: any) {
        localInfo(networkId, target, `/dcc delete: #${cmd.id} — ${e?.message || 'failed'}`);
      }
      return;
    }
    if (cmd.kind === 'clear') {
      try {
        if (cmd.id == null) {
          const n = await dcc.clearFinished();
          localInfo(networkId, target, `/dcc clear: ${n} finished transfer(s) cleared`);
          return;
        }
        await dcc.clearTransfer(cmd.id);
        localInfo(networkId, target, `/dcc clear: #${cmd.id} cleared`);
      } catch (e: any) {
        // The panel's × asks before a partial goes; a command can't, so the
        // server refuses and the explicit /dcc delete comes first.
        if (e?.status === 409 && e?.data?.partial && cmd.id != null) {
          localInfo(
            networkId,
            target,
            `/dcc clear: #${cmd.id} holds a partial download — /dcc delete ${cmd.id} first`,
          );
          return;
        }
        const which = cmd.id == null ? '' : ` #${cmd.id} —`;
        localInfo(networkId, target, `/dcc clear:${which} ${e?.message || 'failed'}`);
      }
      return;
    }
    if (cmd.kind === 'download') {
      const name = dcc.transfers.find((t) => t.id === cmd.id)?.filename;
      try {
        await dcc.download(cmd.id);
        localInfo(networkId, target, `/dcc download: #${cmd.id}${name ? ` ${name}` : ''}`);
      } catch (e: any) {
        localInfo(networkId, target, `/dcc download: #${cmd.id} — ${e?.message || 'failed'}`);
      }
      return;
    }
    // A queued pack that ended without its file, asked for again at the front
    // of its bot's queue (#1085) — what Retry does in the DCC window.
    if (cmd.kind === 'retry') {
      try {
        const t = await dcc.retry(cmd.id);
        localInfo(
          networkId,
          target,
          `/dcc retry: #${t.pack} from ${t.peer_nick} is next in the queue`,
        );
      } catch (e: any) {
        localInfo(networkId, target, `/dcc retry: #${cmd.id} — ${e?.message || 'failed'}`);
      }
      return;
    }
    // accept / reject / cancel — the parser guarantees a numeric id here. They all
    // route through the store's shared act() path.
    const verb = cmd.kind;
    try {
      const t = await dcc.act(cmd.id, verb);
      localInfo(
        networkId,
        target,
        t ? `/dcc ${verb}: #${t.id} ${t.filename} — ${t.state}` : `/dcc ${verb}: #${cmd.id} done`,
      );
    } catch (e: any) {
      localInfo(networkId, target, `/dcc ${verb}: ${e?.message || 'failed'}`);
    }
  }

  // /xdcc (#1085) — the XDCC queue, in EasyXdcc's verbs (lib/commands/xdcc.ts).
  // Adding and removing ride the network's connection, which runs the queue;
  // the bot's DM gets the stored lines saying what happened, so the reply here
  // is a short receipt.
  async function runXdcc(argLine: string, networkId: number | null, target: string): Promise<void> {
    const cmd = parseXdccCommand(argLine);
    const say = (text: string) => localInfo(networkId, target, text);
    if (cmd.kind === 'error') {
      say(`/xdcc: ${cmd.message}`);
      return;
    }
    if (cmd.kind === 'queue') {
      dcc.open();
      try {
        const rows = (await dcc.load()).filter(
          (t) =>
            t.pack != null &&
            t.direction === 'recv' &&
            ACTIVE_STATES.has(t.state) &&
            (networkId == null || t.network_id === networkId) &&
            (!cmd.bot || samePeer(t.network_id, t.peer_nick, cmd.bot)),
        );
        if (!rows.length) {
          say(cmd.bot ? `no packs queued from ${cmd.bot}.` : 'no packs queued.');
          return;
        }
        for (const line of xdccQueueLines(rows)) say(line);
      } catch (e: any) {
        say(`/xdcc: ${e?.message || 'failed to load'}`);
      }
      return;
    }
    if (networkId == null) {
      say('/xdcc: run this from a network buffer');
      return;
    }
    try {
      if (cmd.kind === 'add') {
        const queued = await dcc.queueXdcc(networkId, cmd.bot, cmd.packs);
        say(
          queued.length
            ? `/xdcc: queued ${describePacks(queued.map((t) => t.pack!))} from ${cmd.bot}`
            : `/xdcc: ${describePacks(cmd.packs)} already in the queue for ${cmd.bot}`,
        );
        return;
      }
      const removed = await dcc.unqueueXdcc(networkId, cmd.bot, cmd.packs);
      say(
        removed
          ? `/xdcc: took ${removed} ${removed === 1 ? 'pack' : 'packs'} out of the queue for ${cmd.bot}`
          : `/xdcc: nothing in the queue for ${cmd.bot} to take out`,
      );
    } catch (e: any) {
      say(`/xdcc: ${e?.message || 'failed'}`);
    }
  }

  // A bot's queue as /xdcc queue prints it: the bot, then its packs in order,
  // the one out first.
  function xdccQueueLines(rows: DccTransfer[]): string[] {
    const byBot: DccTransfer[][] = [];
    for (const t of rows) {
      const list = byBot.find(
        (l) =>
          l[0].network_id === t.network_id && samePeer(t.network_id, l[0].peer_nick, t.peer_nick),
      );
      if (list) list.push(t);
      else byBot.push([t]);
    }
    const lines: string[] = [];
    for (const list of byBot) {
      const net = networks.networkById(list[0].network_id ?? -1)?.name;
      lines.push(`${list[0].peer_nick}${net ? ` (${net})` : ''}`);
      const sorted = list.toSorted(
        (a, b) =>
          Number(a.state === 'queued') - Number(b.state === 'queued') ||
          (a.queue_seq ?? 0) - (b.queue_seq ?? 0),
      );
      const cells = sorted.map((t) => [
        `#${t.pack}`,
        t.state === 'requested' && t.bot_acked_at ? "in the bot's queue" : t.state,
        t.state === 'receiving' ? `${percentReceived(t)}%` : '',
        t.state !== 'queued' && !isXdccPlaceholder(t.filename, t.pack) ? t.filename : '',
      ]);
      for (const line of formatColumns(cells)) lines.push(`  ${line}`);
    }
    return lines;
  }

  // One row for the /dcc list output: "#3  movie.mkv  receiving  alice  42%".
  function dccListRow(t: DccTransfer): string[] {
    const pct = t.advertised_size > 0 ? `${percentReceived(t)}%` : '';
    const peer = t.direction === 'send' ? `to ${t.peer_nick}` : `from ${t.peer_nick}`;
    return [`#${t.id}`, t.filename, t.state, peer, pct];
  }

  // A kept file (#1133): its id (what /dcc send takes), name, size, and who sent
  // it, if anyone did.
  function dccFileRow(f: DccFile): string[] {
    return [
      `#${f.id}`,
      f.name,
      formatBytes(f.size),
      f.peer_nick ? `from ${f.peer_nick}` : f.origin,
    ];
  }

  function runSheep(argLine: string, networkId: number | null, target: string): void {
    // The undocumented /sheep (a port of the 1995 eSheep screen mate). The
    // flock is a synced setting (stores/sheep.ts), so every verb that changes
    // it is a settings write: fire it off and report when it lands, like /theme.
    const cmd = parseSheepCommand(argLine);
    const reply = (msg: string) => localInfo(networkId, target, msg);
    const sheep = useSheepStore();
    const fail = (err: unknown) =>
      reply(`/sheep: ${err instanceof Error ? err.message : 'the sheep got lost'}`);
    switch (cmd.kind) {
      case 'error':
        reply(`/sheep: ${cmd.message}`);
        return;
      case 'help':
        for (const line of SHEEP_USAGE_LINES) reply(line);
        return;
      case 'spawn':
        sheep
          .spawn(cmd.color)
          .then((e) => reply(`${sheep.describe(e)} wanders in. Right-click a sheep to shoo it.`))
          .catch(fail);
        return;
      case 'off':
        if (cmd.all) {
          sheep
            .shooAll()
            .then((n) =>
              reply(n === 0 ? 'no sheep here.' : n === 1 ? 'bye, sheep.' : `bye, ${n} sheep.`),
            )
            .catch(fail);
        } else {
          sheep
            .shooLast()
            .then((e) => reply(e ? `bye, ${sheep.describe(e)}.` : 'no sheep here.'))
            .catch(fail);
        }
        return;
      case 'list': {
        const flock = sheep.flock;
        if (flock.length === 0) {
          reply('no sheep here. /sheep brings one.');
          return;
        }
        reply(`sheep (${flock.length}):`);
        flock.forEach((e, i) => reply(`  ${i + 1}. ${sheep.describe(e)} (${e.color})`));
        return;
      }
      case 'sounds':
        if (cmd.on === null) {
          reply(`sheep sounds: ${sheep.sounds ? 'on' : 'off'}`);
          return;
        }
        sheep
          .setSounds(cmd.on)
          .then(() => reply(`sheep sounds: ${cmd.on ? 'on' : 'off'}`))
          .catch(fail);
        return;
      case 'scale':
        if (cmd.scale === null) {
          reply(`sheep scale: ${sheep.scale}`);
          return;
        }
        sheep
          .setScale(cmd.scale)
          .then(() => reply(`sheep scale: ${cmd.scale}`))
          .catch(fail);
        return;
      case 'debug': {
        const lines = sheep.status();
        if (lines.length === 0) {
          reply('no sheep running here.');
          return;
        }
        reply(`sheep running here (${lines.length}):`);
        for (const line of lines) reply(`  ${line}`);
        return;
      }
      case 'about':
        reply('gSheep by Oliver B., from desktopPet (Adriano Petrucci) — the eSheep revival.');
        reply("The sheep is Tatsutoshi Nomura's, 1995. https://github.com/Adrianotiger/desktopPet");
        return;
    }
  }

  // /theme — theme presets over the themes store (slash-command-first; the
  // Themes section in Settings > Appearance is a GUI over the same operations).
  // User-wide like /set, so it runs from anywhere including the system buffer.
  // REST-backed + async → fire-and-forget from handleCommand, reports when
  // settled.
  // /avatars (#607): list the tile sets, point at one, or delete an upload.
  // Names match case-insensitively; a bundled id works as a name too.
  async function runAvatars(
    argLine: string,
    networkId: number | null,
    target: string,
  ): Promise<void> {
    const cmd = parseAvatarsCommand(argLine);
    const reply = (msg: string) => localInfo(networkId, target, msg);
    if (cmd.kind === 'error') return reply(`/avatars: ${cmd.message}`);
    const avatarSets = useAvatarSetsStore();
    const findByName = (name: string) =>
      avatarSets.all.find(
        (s) => s.name.toLowerCase() === name.toLowerCase() || s.id === name.toLowerCase(),
      ) || null;
    if (cmd.kind === 'list') {
      reply(`avatar sets (${avatarSets.all.length}):`);
      for (const s of avatarSets.all) {
        const active = s.id === avatarSets.activeSetId;
        const marks = [s.builtin ? 'built-in' : '', active ? 'active' : '']
          .filter(Boolean)
          .join(', ');
        reply(`  ${active ? '*' : ' '} ${s.name} — ${s.count} tiles${marks ? `  (${marks})` : ''}`);
      }
      const on = settings.effective('look.message.avatars') === true;
      reply(
        on
          ? '  avatars are on (modern layout)'
          : '  avatars are off — Settings › Appearance › Message layout, or /set look.message.avatars true',
      );
      return;
    }
    try {
      const s = findByName(cmd.name);
      if (!s) return reply(`/avatars: no set named "${cmd.name}" — /avatars lists them`);
      if (cmd.kind === 'use') {
        await avatarSets.use(s.id);
        return reply(`generated avatars now use ${s.name}.`);
      }
      if (s.builtin) return reply('/avatars: the built-in set cannot be deleted');
      await avatarSets.remove(Number(s.id));
      return reply(`deleted avatar set ${s.name}.`);
    } catch (e: any) {
      reply(`/avatars: ${e?.message || 'failed'}`);
    }
  }

  async function runTheme(
    argLine: string,
    networkId: number | null,
    target: string,
  ): Promise<void> {
    const cmd = parseThemeCommand(argLine);
    const reply = (msg: string) => localInfo(networkId, target, msg);
    if (cmd.kind === 'error') return reply(`/theme: ${cmd.message}`);
    const themes = useThemesStore();
    // foldThemeName, not toLowerCase(): the server's uniqueness domain is SQLite
    // NOCASE (ASCII-only), and a wider Unicode fold here would silently take the
    // destructive overwrite branch in `save` for a name the server considers new.
    // Built-in ids double as aliases (`/theme apply dark`) — 'dark'/'light' are
    // reserved names, so the shorthand can never collide with a saved theme.
    const findByName = (name: string): ThemePreset | null =>
      themes.all.find(
        (t) =>
          foldThemeName(t.name) === foldThemeName(name) ||
          (t.builtin && t.id === foldThemeName(name)),
      ) || null;

    if (cmd.kind === 'list') {
      const drift = settings.themeDriftKeys.length;
      reply(`themes (${themes.all.length}):`);
      for (const t of themes.all) {
        const active = t.id === themes.activeThemeId;
        const marks = [
          t.builtin ? 'built-in' : '',
          active ? (drift ? 'active, modified' : 'active') : '',
        ]
          .filter(Boolean)
          .join(' — ');
        reply(`  ${active ? '*' : ' '} ${t.name}${marks ? `  (${marks})` : ''}`);
      }
      const mode = settings.effective('look.theme.mode');
      if (mode === 'system') {
        const slotName = (key: string) =>
          themes.byId(String(settings.effective(key) ?? ''))?.name || themes.byId('dark')!.name;
        reply(
          `  mode: system (light → ${slotName('look.theme.light')}, dark → ${slotName('look.theme.dark')})`,
        );
      } else {
        reply('  mode: single (/theme mode system follows the OS light/dark setting)');
      }
      return;
    }

    try {
      if (cmd.kind === 'apply') {
        const t = findByName(cmd.name);
        if (!t) return reply(`/theme: no theme named "${cmd.name}" — /theme lists them`);
        await themes.applyTheme(t.id);
        return reply(`applied theme ${t.name}.`);
      }
      if (cmd.kind === 'save') {
        const err = themeNameError(cmd.name);
        if (err) return reply(`/theme save: ${err}`);
        const existing = findByName(cmd.name);
        if (existing) {
          await themes.saveCurrentInto(Number(existing.id));
          return reply(`updated theme ${existing.name} with the current look.`);
        }
        const created = await themes.saveCurrentAs(cmd.name);
        return reply(`saved current look as theme ${created.name}.`);
      }
      if (cmd.kind === 'delete') {
        const t = findByName(cmd.name);
        if (!t) return reply(`/theme: no theme named "${cmd.name}" — /theme lists them`);
        if (t.builtin) return reply(`/theme: ${t.name} is built-in and can't be deleted`);
        const wasActive = t.id === themes.activeThemeId;
        // The dangling pointer resets to ITS default — per-slot, so a system-mode
        // device in light scheme reverts to the light built-in, not the dark one.
        const revertsTo = themes.byId(
          themes.activePointerKey === 'look.theme.light' ? 'light' : 'dark',
        )!.name;
        await themes.remove(Number(t.id));
        return reply(`deleted theme ${t.name}.${wasActive ? ` Reverted to ${revertsTo}.` : ''}`);
      }
      if (cmd.kind === 'export') {
        const t = cmd.name === null ? null : findByName(cmd.name);
        if (cmd.name !== null && !t) {
          return reply(`/theme: no theme named "${cmd.name}" — /theme lists them`);
        }
        const { file, problem } = themes.exportTheme(t);
        reply(`saved ${file}.`);
        if (problem) reply(`  it will not import as it is: ${problem}`);
        return;
      }
      if (cmd.kind === 'import') {
        host.setThemeImportReply(reply);
        themeImportInputEl.value?.click();
        return;
      }
      if (cmd.kind === 'mode') {
        if (cmd.mode === null) {
          return reply(`look.theme.mode = ${settings.effective('look.theme.mode')}`);
        }
        await settings.setValue('look.theme.mode', cmd.mode);
        return reply(`theme mode set to ${cmd.mode}.`);
      }
      // use <light|dark> <name>
      const t = findByName(cmd.name);
      if (!t) return reply(`/theme: no theme named "${cmd.name}" — /theme lists them`);
      await settings.setValue(`look.theme.${cmd.slot}`, t.id);
      const hint =
        settings.effective('look.theme.mode') === 'single'
          ? ' (takes effect in system mode — /theme mode system)'
          : '';
      return reply(`${cmd.slot}-mode theme set to ${t.name}.${hint}`);
    } catch (e: any) {
      reply(`/theme: ${e?.message || 'failed'}`);
    }
  }

  function runIgnore(argLine: string, networkId: number | null, target: string): boolean {
    const args = argLine.trim();
    if (!args) {
      const list = combinedIgnores(networkId);
      if (!list.length) {
        localInfo(networkId, target, 'ignore list is empty.');
      } else {
        localInfo(networkId, target, `ignore list (${list.length}):`);
        list.forEach(({ entry, scope }, i) =>
          localInfo(networkId, target, formatIgnoreEntry(entry, i + 1, scope === null)),
        );
      }
      return true;
    }
    const parsed = parseIgnoreArgs(args);
    if (parsed.error) {
      localInfo(networkId, target, `/ignore: ${parsed.error}`);
      return true;
    }
    // Default scope is global (null); -network scopes to the current network,
    // which the system buffer doesn't have.
    if (parsed.scopeNetwork && networkId == null) {
      localInfo(
        networkId,
        target,
        '/ignore -network needs an active network — switch to a channel or DM.',
      );
      return true;
    }
    ignores.addRule(parsed.scopeNetwork ? networkId : null, parsed);
    return true;
  }

  function runUnignore(argLine: string, networkId: number | null, target: string): boolean {
    const arg = argLine.trim();
    if (!arg) {
      localInfo(networkId, target, 'usage: /unignore <index|mask>  (index from /ignore)');
      return true;
    }
    const list = combinedIgnores(networkId);
    if (/^\d+$/.test(arg)) {
      const item = list[Number(arg) - 1];
      if (!item) {
        localInfo(networkId, target, `/unignore: no ignore #${arg} (see /ignore)`);
        return true;
      }
      ignores.removeRule(item.scope, { id: item.entry.id });
      localInfo(
        networkId,
        target,
        `removed ignore #${arg}: ${summarizeIgnoreEntry(item.entry, item.scope === null)}`,
      );
      return true;
    }
    // Remove-by-mask matches the stored mask exactly (case-insensitive) across the
    // visible scope. Count local matches so we confirm or report nothing-removed.
    const matches = list.filter(
      ({ entry }) => (entry.mask ?? '').toLowerCase() === arg.toLowerCase(),
    );
    if (!matches.length) {
      localInfo(networkId, target, `/unignore: no ignore with mask "${arg}" (see /ignore)`);
      return true;
    }
    ignores.removeRule(networkId, { mask: arg });
    localInfo(
      networkId,
      target,
      `removed ${matches.length} ignore${matches.length > 1 ? 's' : ''} matching "${arg}".`,
    );
    return true;
  }

  // /highlight and /unhighlight manage the per-user highlight rules (global by
  // default; `-network` scopes to the active network), the same list the settings
  // pane edits. Network-agnostic, so they run from the system buffer too. CRUD is
  // REST-backed (async); the server fans `highlight-rules-changed` to keep other
  // sessions in sync.
  function runHighlight(argLine: string, networkId: number | null, target: string): boolean {
    const args = argLine.trim();
    if (!args) {
      const list = combinedHighlights(networkId);
      if (!list.length) {
        localInfo(networkId, target, 'highlight list is empty.');
      } else {
        localInfo(networkId, target, `highlight list (${list.length}):`);
        list.forEach(({ entry, scope }, i) =>
          localInfo(networkId, target, formatHighlightEntry(entry, i + 1, scope === null)),
        );
      }
      return true;
    }
    const parsed = parseHighlightArgs(args);
    if (parsed.error) {
      localInfo(networkId, target, `/highlight: ${parsed.error}`);
      return true;
    }
    if (parsed.scopeNetwork && networkId == null) {
      localInfo(
        networkId,
        target,
        '/highlight -network needs an active network — switch to a channel or DM.',
      );
      return true;
    }
    highlightRules
      .create({
        pattern: parsed.pattern,
        mask: parsed.mask,
        channels: parsed.channels,
        kind: parsed.kind,
        case_sensitive: parsed.caseSensitive,
        enabled: true,
        networkId: parsed.scopeNetwork ? networkId : null,
      })
      .then((rule) => {
        if (rule)
          localInfo(
            networkId,
            target,
            `highlight added: ${summarizeHighlightEntry(rule, rule.networkIds.length === 0)}`,
          );
        return rule;
      })
      .catch((e: any) => localInfo(networkId, target, `/highlight: ${e?.message || 'failed'}`));
    return true;
  }

  function runUnhighlight(argLine: string, networkId: number | null, target: string): boolean {
    const arg = argLine.trim();
    if (!arg) {
      localInfo(networkId, target, 'usage: /unhighlight <index|text>  (index from /highlight)');
      return true;
    }
    const list = combinedHighlights(networkId);
    const autoHint =
      'auto-managed (tracks your nick) and read-only — it follows your nick automatically';
    if (/^\d+$/.test(arg)) {
      const item = list[Number(arg) - 1];
      if (!item) {
        localInfo(networkId, target, `/unhighlight: no highlight #${arg} (see /highlight)`);
        return true;
      }
      if (item.entry.auto_managed) {
        localInfo(networkId, target, `/unhighlight: #${arg} is ${autoHint}`);
        return true;
      }
      const summary = summarizeHighlightEntry(item.entry, item.scope === null);
      highlightRules
        .remove(item.entry.id)
        .then(() => localInfo(networkId, target, `removed highlight #${arg}: ${summary}`))
        .catch((e: any) => localInfo(networkId, target, `/unhighlight: ${e?.message || 'failed'}`));
      return true;
    }
    // Remove by keyword/mask text (case-insensitive, exact match of pattern OR
    // mask — check both, since a rule can carry both and `??` would hide the mask).
    const lc = arg.toLowerCase();
    const matches = list.filter(
      ({ entry }) =>
        (entry.pattern ?? '').toLowerCase() === lc || (entry.mask ?? '').toLowerCase() === lc,
    );
    const removable = matches.filter(({ entry }) => !entry.auto_managed);
    if (!matches.length) {
      localInfo(networkId, target, `/unhighlight: no highlight matching "${arg}" (see /highlight)`);
      return true;
    }
    if (!removable.length) {
      localInfo(networkId, target, `/unhighlight: "${arg}" is ${autoHint}`);
      return true;
    }
    Promise.all(removable.map(({ entry }) => highlightRules.remove(entry.id)))
      .then(() =>
        localInfo(
          networkId,
          target,
          `removed ${removable.length} highlight${removable.length > 1 ? 's' : ''} matching "${arg}".`,
        ),
      )
      .catch((e: any) => localInfo(networkId, target, `/unhighlight: ${e?.message || 'failed'}`));
    return true;
  }

  // /alias and /unalias (#276) manage the per-user alias list, the same one the
  // Settings pane edits. Network-agnostic, so they run from the system buffer.
  function runAlias(
    argLine: string,
    networkId: number | null,
    target: string,
    verb: 'alias' | 'unalias' = 'alias',
  ): boolean {
    const reply = (msg: string) => localInfo(networkId, target, msg);
    if (verb === 'unalias' && !argLine) {
      reply('usage: /unalias <name>');
      return true;
    }
    const parsed = parseAliasArgs(argLine);
    const failed = (e: any) => reply(`/${verb}: ${e?.message || 'failed'}`);
    switch (parsed.kind) {
      case 'error':
        reply(`/${verb}: ${parsed.error}`);
        break;
      case 'list':
        for (const line of aliasListLines(aliases.aliases, parsed.prefix)) reply(line);
        break;
      case 'remove':
        if (!aliases.find(parsed.name)) {
          reply(`/${verb}: no alias called /${parsed.name}`);
          break;
        }
        aliases
          .remove(parsed.name)
          .then(() => reply(`removed alias /${parsed.name}`))
          .catch(failed);
        break;
      case 'set':
        aliases
          .set(parsed.name, parsed.body)
          .then(({ alias, created }) =>
            reply(
              `alias /${alias.name} ${created ? 'added' : 'changed'}` +
                (resolveVerb(alias.name) ? `, in place of the /${alias.name} command` : ''),
            ),
          )
          .catch(failed);
        break;
    }
    return true;
  }

  // Resolve a /network ref to a configured network. Prefer a case-insensitive
  // name match (folds inconsistent server casing like the rest of the app), then
  // fall back to a numeric id so `/network connect 3` works too.
  function resolveNetwork(nameOrId: string): Network | null {
    const lower = nameOrId.toLowerCase();
    const byName = networks.networks.find((n) => n.name.toLowerCase() === lower);
    if (byName) return byName;
    const id = Number(nameOrId);
    return Number.isInteger(id) ? networks.networkById(id) : null;
  }

  // Render the configured networks as an aligned table into the system buffer.
  function listNetworks(networkId: number | null, target: string): void {
    const list = networks.networks;
    if (!list.length) {
      localInfo(
        networkId,
        target,
        'no networks configured — /network add -host <address> -nick <nick> <name>',
      );
      return;
    }
    const rows = [
      ['#', 'NAME', 'ADDRESS', 'NICK', 'STATE'],
      ...list.map((n, i) => [
        String(i + 1),
        n.name,
        `${n.host}:${n.port}${n.tls ? ' (tls)' : ''}`,
        n.nick,
        networks.states[n.id]?.state ?? 'off',
      ]),
    ];
    for (const line of formatColumns(rows)) localInfo(networkId, target, line);
  }

  // Move a network to a 1-based position by rebuilding the full id order and
  // handing it to reorder() — the same store action the drag-to-reorder UI uses.
  // Returns the effective (clamped) 1-based position so the caller reports where
  // it actually landed, not the requested slot.
  async function moveNetwork(net: Network, position: number): Promise<number> {
    const ids = networks.networks.map((n) => n.id).filter((id) => id !== net.id);
    const index = Math.min(position - 1, ids.length);
    ids.splice(index, 0, net.id);
    await networks.reorder(ids);
    return index + 1;
  }

  // /network — manage IRC networks from the input bar, driving the same store as
  // the sidebar (#356, slash-command-first per #353). It's
  // network-agnostic (runs from the system buffer); output lands in the buffer the
  // command came from. Store writes are async, so — like ackedSend — we kick them
  // off and report success/failure via localInfo when they settle.
  async function runNetwork(
    argLine: string,
    networkId: number | null,
    target: string,
  ): Promise<void> {
    const cmd = parseNetworkCommand(argLine);
    const reply = (msg: string) => localInfo(networkId, target, msg);

    if (cmd.kind === 'error') return reply(`/network: ${cmd.message}`);
    if (cmd.kind === 'list') return listNetworks(networkId, target);

    if (cmd.kind === 'add') {
      try {
        const net = await networks.create({ ...cmd.input, name: cmd.name } as Partial<Network>);
        const tls = cmd.input.tls ? ' (tls)' : '';
        // create() is an explicit "save & connect" server-side, so it dials now.
        reply(`added ${net.name} — ${cmd.input.host}:${cmd.input.port}${tls}, connecting…`);
        // Minted before that dial, so it is already on the wire — print it here
        // rather than making the user go and ask for it.
        const minted = (net as Record<string, unknown>).client_cert as ClientCertInfo | null;
        if (minted && !('unusable' in minted)) {
          reply('client certificate:');
          printFingerprints(minted, reply);
          reply('once connected: /msg NickServ CERT ADD');
        }
      } catch (err) {
        reply(`/network add failed: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
      return;
    }

    // Everything else acts on an existing network — resolve it up front so a typo
    // gives a clean "no network matching" instead of a raw 404.
    const net = resolveNetwork(cmd.ref);
    if (!net) return reply(`/network: no network matching "${cmd.ref}"`);

    try {
      switch (cmd.kind) {
        case 'modify':
          await networks.update(net.id, cmd.input as Partial<Network>);
          return reply(`updated ${net.name}`);
        case 'remove':
          await networks.remove(net.id);
          return reply(`removed ${net.name}`);
        case 'connect':
          await networks.connect(net.id);
          return reply(`connecting to ${net.name}…`);
        case 'disconnect':
          await networks.disconnect(net.id);
          return reply(`disconnecting from ${net.name}…`);
        case 'move': {
          const landed = await moveNetwork(net, cmd.position);
          return reply(`moved ${net.name} to position ${landed}`);
        }
        case 'cert':
          // `return await`, not `return`: a promise returned out of a try block
          // settles after the block has exited, so its rejection would skip the
          // catch below — and the sole caller is `void runNetwork(...)`, so the
          // user would get no output at all when the server said no.
          return await runNetworkCert(cmd.action, net, reply);
      }
    } catch (err) {
      reply(`/network ${cmd.kind} failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  }

  // CertFP (#459). The fingerprint is the whole point of the command: it is what
  // the user pastes into `/msg NickServ CERT ADD`, and it only exists once the
  // pair has been written.
  async function runNetworkCert(
    action: 'show' | 'generate' | 'remove',
    net: Network,
    reply: (msg: string) => void,
  ): Promise<void> {
    if (action === 'remove') {
      await networks.removeCertificate(net.id);
      return reply(`removed the client certificate from ${net.name}`);
    }
    if (action === 'generate') {
      const cert = await networks.attachCertificate(net.id, { mode: 'generate' });
      reply(`new client certificate for ${net.name}`);
      printFingerprints(cert, reply);
      // No fingerprint on the command: services take it from the connection
      // itself, which is the one form that works on every network regardless of
      // which digest it wants.
      return reply('reconnect, then: /msg NickServ CERT ADD');
    }
    const stored = (net as Record<string, unknown>).client_cert as
      | ClientCertInfo
      | null
      | undefined;
    if (!stored) {
      return reply(`${net.name} has no client certificate — /network cert ${net.name} new`);
    }
    if ('unusable' in stored) {
      return reply(
        `${net.name}'s client certificate can't be read — it blocks connecting; /network cert ${net.name} remove`,
      );
    }
    reply(`${net.name} client certificate — expires ${userDate(stored.validTo)}`);
    printFingerprints(stored, reply);
  }

  // All three digests, because which one a network accepts is its own business —
  // Libera takes SHA-512 only, ergo and most Atheme networks SHA-256, older
  // ratbox-family ones SHA-1 — and none is derivable from another.
  function printFingerprints(cert: ClientCertDigest, reply: (msg: string) => void): void {
    reply(`  sha512 ${cert.sha512}`);
    reply(`  sha256 ${cert.sha256}`);
    reply(`  sha1   ${cert.sha1}`);
  }

  // Whether a registry option is exposed to /set, /get, and the listing — the
  // same surface the Settings UI shows. An option qualifies only if it lives under
  // a real sidebar category (this excludes internal keys whose category is
  // intentionally absent from CATEGORIES, e.g. system.timezone, which the client
  // auto-syncs) AND is visible in this edition (selfHostedOnly knobs are hidden in
  // the hosted build). Category *kind* is irrelevant: bespoke panes like
  // Notifications still own registry-backed keys, which belong in the surface.
  // The category a setting is listed under: its own, or for a key a bespoke
  // section draws (the message layout, the avatars), the pane that section is in.
  function commandCategory(opt: SettingOption): string {
    return COMMAND_CATEGORY_HOME[opt.category] ?? opt.category;
  }

  function settingExposed(opt: SettingOption): boolean {
    return (
      CATEGORIES.some((c) => c.id === commandCategory(opt)) &&
      // ⚠ Same visibility rule as the settings pane, deliberately. `/set` is a first-class way to
      // operate every setting, so a key hidden in one surface and offered in the other is a
      // half-hidden feature — and `requiresFeature` keys have no server behind them at all.
      optionVisible(opt, {
        isNode: config.isNode,
        features: config.features,
      })
    );
  }

  function lookupSetting(key: string): SettingOption | null {
    const opt = getOption(key);
    return opt && settingExposed(opt) ? opt : null;
  }

  // /set with no value lists every exposed registry key + current value, grouped
  // by Settings category. Passkeys, push subscriptions, and drag-to-reorder stay
  // GUI-only by design (#357) — they aren't registry-driven, so they don't appear.
  function listSettings(networkId: number | null, target: string): void {
    localInfo(networkId, target, 'settings — /set <key> <value> to change, /get <key> to read:');
    for (const cat of CATEGORIES) {
      const opts = REGISTRY.filter((o) => commandCategory(o) === cat.id && settingExposed(o));
      if (!opts.length) continue;
      localInfo(networkId, target, `${cat.label.toLowerCase()}:`);
      const rows = opts.map((o) => [
        `  ${o.key}`,
        formatSettingValue(o, settings.effective(o.key)),
      ]);
      for (const line of formatColumns(rows)) localInfo(networkId, target, line);
    }
  }

  // /set <key> <value> — coerce to the typed value and write through the same
  // store the Settings panes use. /set alone (or `?`) lists keys (#357).
  function runSet(argLine: string, networkId: number | null, target: string): void {
    const reply = (msg: string) => localInfo(networkId, target, msg);
    const args = splitSetArgs(argLine);
    if (args.kind === 'list') return listSettings(networkId, target);
    const opt = lookupSetting(args.key);
    if (!opt) return reply(`/set: unknown setting "${args.key}" — /set lists available keys`);
    if (args.kind === 'keyonly') {
      // A text key's empty value is only reachable as `""` — a bare `/set key `
      // trims down to exactly this branch — so say so where the user is stuck.
      const empty = opt.type === 'string' || opt.type === 'string-list' ? '; "" to empty it' : '';
      return reply(`usage: /set ${opt.key} <value>  (or /get ${opt.key} to read it${empty})`);
    }
    const coerced = coerceSettingValue(opt, args.rawValue);
    if (!coerced.ok) return reply(`/set: ${coerced.error}`);
    settings
      .setValue(opt.key, coerced.value)
      .then(() => reply(`set ${opt.key} = ${formatSettingValue(opt, coerced.value)}`))
      .catch((err: unknown) =>
        reply(`/set failed: ${err instanceof Error ? err.message : 'unknown error'}`),
      );
  }

  // /get <key> — read a setting into the buffer, noting the default when changed.
  function runGet(argLine: string, networkId: number | null, target: string): void {
    const reply = (msg: string) => localInfo(networkId, target, msg);
    const parts = argLine.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return reply('usage: /get <key>  (/set lists available keys)');
    // Reject extra tokens (parity with /network) so a missing-quote typo doesn't
    // silently read just the first word.
    if (parts.length > 1) return reply('usage: /get <key>  (one key at a time)');
    const opt = lookupSetting(parts[0]);
    if (!opt) return reply(`/get: unknown setting "${parts[0]}" — /set lists available keys`);
    reply(`${opt.key} = ${formatSettingValue(opt, settings.effective(opt.key))}`);
    if (settings.isModified(opt.key)) {
      // Baseline, not opt.default: a themed key under a non-default theme resets
      // to the THEME's value, and this line advertises what reset restores.
      reply(`  default: ${formatSettingValue(opt, settings.baseline(opt.key))}`);
    }
  }

  // Where an alias (#276) is being run, for `$channel`, `$nick` and `$network`.
  function aliasContext(networkId: number | null, target: string): AliasContext {
    if (networkId == null) return { channel: '', nick: '', network: '' };
    return {
      // A `:server:` buffer is no place to send to; a channel, a nick and a
      // `=nick` DCC chat all are.
      channel: target.startsWith(':') ? '' : target,
      nick: networks.states[networkId]?.nick || '',
      network: networks.networks.find((n) => n.id === networkId)?.name ?? '',
    };
  }

  function cmdCommands(networkId: number | null, target: string): boolean {
    for (const commandLine of helpLines()) localInfo(networkId, target, commandLine);
    // The input bar's "try /commands" has done its job (#1494). Best-effort:
    // a failed write leaves the hint up until the next run. Not held for the
    // settings to load: writing it twice is harmless, missing it is not.
    if (settings.effective(COMMANDS_SEEN_SETTING) !== true) {
      settings.setValue(COMMANDS_SEEN_SETTING, true).catch(() => {});
    }
    return true;
  }

  function cmdAway(
    line: string,
    networkId: number | null,
    target: string,
    argLine: string,
    verb: 'away' | 'back',
  ): boolean {
    // The network it's typed on, which the server widens to every network for
    // -all or the away.all_networks setting (#994). From the system buffer
    // there's no network, so it's every network. Empty message → clear away.
    const { all, rest } = parseAwayFlag(argLine);
    if (all === false && networkId == null) {
      localInfo(
        networkId,
        target,
        `/${verb} -one: there's no network here. Run it in a network's buffer.`,
      );
      return true;
    }
    return sendOrToast(
      {
        type: verb,
        ...(verb === 'away' ? { message: rest } : {}),
        ...(networkId != null ? { networkId } : {}),
        ...(all !== undefined ? { all } : {}),
      },
      line,
    );
  }

  function cmdSetkey(
    line: string,
    networkId: number,
    target: string,
    argLine: string,
    verb: 'setkey' | 'delkey' | 'showkey' | 'keyx',
  ): boolean {
    // FiSH (#1607). The server holds the keys and answers in this buffer.
    const here = networkId ? buffers.byKey(bufferKey(networkId, target)) : null;
    // History keeps the command without its key, whatever was typed to get
    // here (an alias, a key with spaces that is about to be refused).
    if (verb === 'setkey') host.setHistoryKeeps(withoutFishKey(`/setkey ${argLine}`));
    const parsed = parseFishCommand(
      verb,
      argLine,
      here && (here.kind === 'channel' || here.kind === 'dm') ? target : null,
    );
    if (!parsed.ok) {
      localInfo(networkId, target, parsed.usage);
      return true;
    }
    return sendOrToast(
      {
        type: 'fish',
        action: parsed.action,
        networkId,
        target: parsed.target,
        issuingTarget: target,
        ...(parsed.key ? { key: parsed.key } : {}),
      },
      withoutFishKey(line),
    );
  }

  function cmdMe(line: string, networkId: number, target: string, argLine: string): boolean {
    // A /me can be the reply (#993) — any other command leaves it pending, and
    // so does an empty /me, which the server refuses without sending anything.
    const taken = argLine.trim() ? takeReply() : null;
    const sent = ackedSend(
      {
        type: 'action',
        networkId,
        target,
        ...asked(argLine),
        ...(taken ? { replyTo: taken.reply.messageId } : {}),
      },
      argLine,
      { networkId, target, line, reply: taken },
    );
    if (!sent) giveBackReply(taken);
    return sent;
  }

  function cmdCtcp(line: string, networkId: number, target: string, rest: string[]): boolean {
    // /ctcp <nick> <type> [args] — send a CTCP query (#263). The cell frames
    // and sends it, echoes locally, and routes the reply back to this buffer.
    const who = rest[0];
    const type = rest[1];
    if (!who || !type) {
      localInfo(networkId, target, 'usage: /ctcp <nick> <type> [args] — e.g. /ctcp bob VERSION');
      return true;
    }
    const ctcpArgs = rest.slice(2).join(' ');
    return sendOrToast(
      {
        type: 'ctcp',
        networkId,
        target: who,
        issuingTarget: target,
        ctcpType: type,
        args: ctcpArgs,
      },
      line,
    );
  }

  function cmdPing(line: string, networkId: number, target: string, rest: string[]): boolean {
    // /ping [nick] — CTCP PING for round-trip latency (#263). Defaults to the
    // current DM's peer when no nick is given — never a channel, so /ping in an
    // `&local` channel doesn't ping the whole channel, and never a `=nick` DCC
    // chat's buffer name, which isn't a nick (see bufferPeer).
    const who = rest[0] || bufferPeer(target);
    if (!who) {
      localInfo(networkId, target, 'usage: /ping <nick> (a nick is only optional inside a DM)');
      return true;
    }
    return sendOrToast(
      {
        type: 'ctcp',
        networkId,
        target: who,
        issuingTarget: target,
        ctcpType: 'PING',
        args: '',
      },
      line,
    );
  }

  function cmdMsg(line: string, networkId: number, target: string, rest: string[]): boolean {
    const [who, ...msgParts] = rest;
    if (!who) return true;
    const body = msgParts.join(' ');
    // To `@#chan`, the line is the channel's (STATUSMSG, #1408).
    const channel = statusmsgChannel(who, networks.states[networkId]?.modeSpec?.statusmsg ?? '');
    if (body) {
      if (
        !ackedSend({ type: 'send', networkId, target: who, ...asked(body) }, body, {
          networkId,
          target,
          line,
        })
      )
        return false;
      buffers.activate(networkId, channel ?? who);
    } else if (channel) {
      buffers.activate(networkId, channel);
    } else {
      buffers.openDm(networkId, who);
    }
    return true;
  }

  function cmdNs(
    line: string,
    networkId: number,
    target: string,
    cmd: string,
    argLine: string,
  ): boolean {
    // /ns and /cs are the near-universal shortcuts for messaging NickServ
    // and ChanServ. Route as a raw PRIVMSG rather than a `send` so the body
    // (often `identify <password>`) is never echoed into a buffer and no
    // service DM buffer is forced open.
    const service = cmd.toLowerCase() === 'ns' ? 'NickServ' : 'ChanServ';
    if (!argLine) {
      localInfo(networkId, target, `usage: /${cmd.toLowerCase()} <text> — message ${service}`);
      return true;
    }
    return sendRaw(networkId, target, `PRIVMSG ${service} :${argLine}`, line);
  }

  function cmdJoin(line: string, networkId: number, rest: string[]): boolean {
    if (rest[0]) {
      const ch = ensureChannelPrefix(rest[0]);
      // A channel key is a single whitespace-free token — take just the next
      // arg, not the rest joined (which would fold trailing words into an
      // invalid, space-bearing key).
      const key = rest[1] || undefined;
      // Switch to the channel if we're already in it; otherwise join. Returns
      // false only when a JOIN had to be sent but the socket was closed.
      if (buffers.joinOrActivate(networkId, ch, key)) return true;
      toastSendFailure('disconnected', line);
      return false;
    }
    return true;
  }

  function cmdPart(
    line: string,
    networkId: number,
    target: string,
    cmd: string,
    rest: string[],
    argLine: string,
  ): boolean {
    // /part leaves the channel but KEEPS the buffer so the user can scroll
    // history and rejoin later. The buffer just renders dimmed in the
    // sidebar. Use /close to actually drop a buffer.
    //
    // /part [reason]        — leave the CURRENT channel with that reason
    // /part <#chan> [reason] — leave a named channel (same shape as /kick,
    // /topic). Reading the first word as a channel unconditionally meant
    // `/part heading out` tried to part a channel named "heading" and
    // silently stayed put; a leading # now distinguishes the two.
    let channel;
    let reason;
    if (isChannelArgAmbiguous(rest[0], networkId)) {
      channel = rest[0];
      reason = line
        .slice(1 + cmd.length)
        .trim()
        .slice(channel.length)
        .trim();
    } else {
      channel = isChannelTarget(target) ? target : null;
      reason = argLine;
    }
    if (!channel) {
      localInfo(networkId, target, 'usage: /part [#chan] [reason] — no channel context');
      return true;
    }
    return sendOrToast({ type: 'part', networkId, channel, reason }, line);
  }

  function cmdClear(line: string, networkId: number, target: string, argLine: string): boolean {
    // /clear            — hide everything currently in the buffer up to now;
    //                     a "cleared at …" divider and an undo affordance
    //                     replace the hidden region.
    // /clear off|undo   — drop the marker so hidden messages reappear.
    const arg = argLine.trim().toLowerCase();
    if (arg === 'off' || arg === 'undo') {
      return sendOrToast({ type: 'unclear-buffer', networkId, target }, line);
    }
    return sendOrToast({ type: 'clear-buffer', networkId, target }, line);
  }

  function cmdMerge(networkId: number, target: string, argLine: string): boolean {
    // /merge [nick|#chan] — fold another buffer's history into this one
    // (#1007). Never done from here: it opens the form, which is the confirm.
    const buf = networkId ? buffers.byKey(bufferKey(networkId, target)) : null;
    useMergeBuffersStore().openPrompt({
      networkId,
      intoId: buf && isMergeable(buf) ? buf.id : null,
      fromName: argLine.trim(),
    });
    return true;
  }

  function cmdExport(networkId: number, target: string, argLine: string): boolean {
    // /export           — this buffer's logs as text (#1335)
    // /export network   — every buffer on this network
    // /export all       — every network
    const scope = parseExportScope(argLine);
    if (!scope) {
      localInfo(networkId, target, 'usage: /export [network|all]');
      return true;
    }
    void exportLogs(scope, networkId, target);
    return true;
  }

  function cmdRetention(line: string, networkId: number, target: string, argLine: string): boolean {
    // /retention           — what's kept in THIS buffer, and why
    // /retention <lines>   — cap this buffer (0 or >= 1000; deletion is permanent)
    // /retention off       — unlimited here (still under any server ceiling)
    // /retention default   — drop the override, inherit Settings → Data
    // Server/system pseudo-buffers don't hold prunable history (the server
    // verb refuses them SILENTLY, like every malformed verb) — say so here
    // instead of letting a set look like it worked.
    if (!networkId || target.startsWith(':server:') || target === SYSTEM_KEY) {
      localInfo(networkId, target, 'retention: not available in this buffer');
      return true;
    }
    // The registry's own bounds — the same numbers the server validates
    // with, so this guard can't drift from what the verb accepts.
    const linesOpt = getOption('data.retention.lines');
    const floor = linesOpt?.type === 'int' ? (linesOpt.minNonzero ?? 0) : 1000;
    const maxLines = (linesOpt?.type === 'int' ? linesOpt.max : undefined) ?? 10_000_000;
    const arg = argLine.trim().toLowerCase();
    if (!arg) {
      void (async () => {
        try {
          const info = await api(
            `/api/retention/buffer?networkId=${networkId}&target=${encodeURIComponent(target)}`,
          );
          const cap =
            info.effectiveLines > 0
              ? `the last ${info.effectiveLines.toLocaleString()} lines`
              : 'everything (no line cap)';
          const src =
            info.overrideLines === null
              ? 'inherited from Settings → Data'
              : info.overrideLines === 0
                ? 'override: unlimited here'
                : `override: ${info.overrideLines.toLocaleString()}`;
          localInfo(networkId, target, `retention: keeping ${cap} (${src})`);
          if (info.effectiveEventHours > 0) {
            localInfo(
              networkId,
              target,
              `retention: join/part/quit noise is pruned after ${info.effectiveEventHours}h`,
            );
          }
          if (info.recentLinesPerDay > 0 && info.effectiveLines > 0) {
            const days = info.effectiveLines / info.recentLinesPerDay;
            localInfo(
              networkId,
              target,
              `retention: recent pace ~${info.recentLinesPerDay.toLocaleString()} lines/day` +
                ` — the cap holds ${days >= 1 ? `≈ ${Math.round(days)} day(s)` : 'under a day'} here`,
            );
          }
        } catch {
          localInfo(networkId, target, 'retention: could not load info for this buffer');
        }
      })();
      return true;
    }
    if (arg === 'default' || arg === 'inherit') {
      return sendOrToast({ type: 'set-buffer-retention', networkId, target, maxLines: null }, line);
    }
    if (arg === 'off' || arg === 'unlimited') {
      return sendOrToast({ type: 'set-buffer-retention', networkId, target, maxLines: 0 }, line);
    }
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 0 || n > maxLines || (n !== 0 && n < floor)) {
      localInfo(
        networkId,
        target,
        `usage: /retention [lines | off | default] — lines is 0 or ` +
          `${floor.toLocaleString()}–${maxLines.toLocaleString()}; deletion is permanent`,
      );
      return true;
    }
    return sendOrToast({ type: 'set-buffer-retention', networkId, target, maxLines: n }, line);
  }

  // Metadata set on somebody else (#1449): kept by Lurker, never sent to the
  // network. The server echoes a save to every session.
  function cmdNickmeta(networkId: number, target: string, argLine: string): boolean {
    if (networkId == null) {
      localInfo(networkId, target, "/nickmeta: there's no network here.");
      return true;
    }
    const palette = settings.effective('look.nick.colors') as string[];
    const parsed = parseNickMetaCommand(argLine, {
      paletteSize: palette.length,
      snap: (hex) => nickColors.slotNearest(normalizeMetadataColor(hex)),
      isSelf: (nick) => networks.isOwnNick(networkId, nick),
    });
    if ('error' in parsed) {
      localInfo(networkId, target, parsed.error);
      return true;
    }
    if (parsed.op === 'list') {
      const set = Object.entries(nickMetadata.valuesFor(networkId, parsed.nick) ?? {});
      localInfo(
        networkId,
        target,
        set.length
          ? `${parsed.nick}: ${set
              .map(([key, value]) =>
                value === null
                  ? `${key} hidden`
                  : `${key} ${key === METADATA_COLOR_KEY ? Number(value) + 1 : value}`,
              )
              .join(', ')}`
          : `You have set nothing on ${parsed.nick}.`,
      );
      return true;
    }
    if (parsed.op === 'reset') nickMetadata.reset(networkId, parsed.nick, parsed.key);
    else nickMetadata.set(networkId, parsed.nick, parsed.key, parsed.value);
    return true;
  }

  // IRCv3 metadata (#607): our own keys. The reply (a 761, or a FAIL) is
  // echoed by the server where a /command's reply goes. A change is saved
  // per network (#1189): by the server as it goes out, or here by REST when
  // the network isn't connected, to be set at the next connect.
  function cmdMetadata(
    line: string,
    networkId: number,
    target: string,
    argLine: string,
    verb: 'metadata' | 'avatar' | 'color' | 'tz' | 'displayname',
  ): boolean {
    if (networkId == null) {
      localInfo(
        networkId,
        target,
        `/${verb}: there's no network here. Run it in a network's buffer.`,
      );
      return true;
    }
    const parsed =
      verb === 'avatar'
        ? parseAvatarCommand(argLine)
        : verb === 'displayname'
          ? parseDisplayNameCommand(argLine)
          : verb === 'color'
            ? parseColorCommand(argLine)
            : verb === 'tz'
              ? parseTzCommand(argLine)
              : parseMetadataCommand(argLine);
    if ('error' in parsed) {
      localInfo(networkId, target, parsed.error);
      return true;
    }
    const netState = networks.states[networkId];
    // A write only: reading someone's metadata needs no room for our own keys.
    const refusal = parsed.write ? ownMetadataRefusal(netState) : null;
    if (refusal) {
      localInfo(networkId, target, `/${verb}: ${refusal}.`);
      return true;
    }
    return sendRaw(networkId, target, parsed.line, line);
  }

  function cmdFlushq(line: string, networkId: number, target: string): boolean {
    // HexChat's name for it (#1322). The server marks each dropped message
    // not sent in its own buffer; this line is the count, or that there was
    // nothing to drop.
    const pending = socketSendWithAck({ type: 'flush-send-queue', networkId });
    if (!pending) {
      toastSendFailure('disconnected', line);
      return false;
    }
    void pending.then((result) => {
      if (!result.ok) {
        toastSendFailure(result.error ?? 'unknown', line);
        return;
      }
      const dropped = (result.data as { dropped?: number } | undefined)?.dropped ?? 0;
      localInfo(
        networkId,
        target,
        dropped === 0
          ? 'nothing of yours is waiting to be sent'
          : `dropped ${dropped} waiting ${dropped === 1 ? 'message' : 'messages'}`,
      );
    });
    return true;
  }

  function cmdWhois(networkId: number, target: string, rest: string[]): boolean {
    const who = rest[0];
    if (!who) {
      localInfo(networkId, target, 'usage: /whois <nick>');
      return true;
    }
    // openViewer kicks the WHOIS itself (issue #92) so we don't double-fire.
    // The modal renders whatever's cached immediately and replaces it when
    // the new whois_result lands.
    useWhoisStore().openViewer(networkId, who);
    return true;
  }

  function cmdKick(line: string, networkId: number, target: string, rest: string[]): boolean {
    // /kick <nick> [reason]            (in a channel buffer)
    // /kick <#chan> <nick> [reason]    (anywhere)
    let channel;
    let nick;
    let reason;
    if (isChannelArg(rest[0])) {
      channel = rest[0];
      nick = rest[1];
      reason = rest.slice(2).join(' ');
    } else {
      channel = isChannelTarget(target) ? target : null;
      nick = rest[0];
      reason = rest.slice(1).join(' ');
    }
    if (!channel) {
      localInfo(networkId, target, 'usage: /kick [#chan] <nick> [reason] — no channel context');
      return true;
    }
    if (!nick) {
      localInfo(networkId, target, 'usage: /kick [#chan] <nick> [reason]');
      return true;
    }
    const trailer = reason ? ` :${reason}` : '';
    return sendRaw(networkId, target, `KICK ${channel} ${nick}${trailer}`, line);
  }

  function cmdRename(line: string, networkId: number, target: string, rest: string[]): boolean {
    // /rename <#newname> [reason]          (in a channel buffer)
    // /rename <#chan> <#newname> [reason]  (anywhere)
    // IRCv3 draft/channel-rename (#858). The server's answer does the rest:
    // a RENAME moves the buffer for everyone in it, a refusal is said in
    // the channel.
    const parsed = parseRename(rest, target, (name) => !!buffers.findByTarget(networkId, name));
    if ('error' in parsed) {
      localInfo(networkId, target, parsed.error);
      return true;
    }
    return sendRaw(networkId, target, parsed.line, line);
  }

  function cmdInvite(line: string, networkId: number, target: string, rest: string[]): boolean {
    // /invite <nick>             (in a channel buffer → invite to it)
    // /invite <nick> <#chan>     (anywhere)
    // /invite <#chan> <nick>     (channel-first, mirroring /kick)
    let channel;
    let nick;
    if (isChannelArg(rest[0])) {
      channel = rest[0];
      nick = rest[1];
    } else {
      nick = rest[0];
      channel = isChannelArg(rest[1]) ? rest[1] : isChannelTarget(target) ? target : null;
    }
    if (!nick) {
      localInfo(networkId, target, 'usage: /invite <nick> [#channel]');
      return true;
    }
    if (!channel) {
      localInfo(networkId, target, 'usage: /invite <nick> [#channel] — no channel context');
      return true;
    }
    // Wire order is INVITE <nick> <channel> (note: irc-framework's own
    // .invite() flips the args — we build the raw line directly so it can't).
    return sendRaw(networkId, target, `INVITE ${nick} ${channel}`, line);
  }

  function cmdTopic(
    line: string,
    networkId: number,
    target: string,
    cmd: string,
    rest: string[],
    argLine: string,
  ): boolean {
    // /topic                        — ask for the current channel's topic; the
    //                                 server says it in the channel (#1270)
    // /topic <text>                 — set on current channel
    // /topic <#chan> [text]         — set/show on another channel
    let channel;
    let body;
    if (isChannelArgAmbiguous(rest[0], networkId)) {
      channel = rest[0];
      body = line
        .slice(1 + cmd.length)
        .trim()
        .slice(channel.length)
        .trim();
    } else {
      channel = isChannelTarget(target) ? target : null;
      body = argLine;
    }
    if (!channel) {
      localInfo(networkId, target, 'usage: /topic [#chan] [text] — no channel context');
      return true;
    }
    const trailer = body ? ` :${body}` : '';
    return sendRaw(networkId, target, `TOPIC ${channel}${trailer}`, line);
  }

  function cmdChannel(
    networkId: number,
    target: string,
    rest: string[],
    verb: 'channel' | 'chan',
  ): boolean {
    // /channel          — Channel Settings for the current channel
    // /channel <#chan>  — for another channel with a buffer here
    // mIRC's /channel opens its Channel Central the same way (#1270).
    const usage = `usage: /${verb} [#chan]`;
    // Completing a channel name leaves a space behind it, and with it an
    // empty last word.
    const named = rest.filter(Boolean);
    if (named.length > 1 || (named[0] && !isChannelArg(named[0]))) {
      localInfo(networkId, target, usage);
      return true;
    }
    const channel = named[0] || (isChannelTarget(target) ? target : null);
    if (!channel) {
      localInfo(networkId, target, `${usage} — no channel context`);
      return true;
    }
    const held = buffers.findByTarget(networkId, channel);
    if (!held) {
      localInfo(networkId, target, `/${verb}: ${channel} isn't open here.`);
      return true;
    }
    channelModal.open(networkId, held.target);
    return true;
  }

  function cmdMode(
    line: string,
    networkId: number,
    target: string,
    rest: string[],
    argLine: string,
  ): boolean {
    // /mode <flags>                  — apply to current channel
    // /mode <target> <flags...>      — apply to target (channel or self)
    if (!rest.length) {
      localInfo(networkId, target, 'usage: /mode [target] <flags> [args]');
      return true;
    }
    // ⚠ `+local` is both a valid flag string and a valid channel name, so the leading-sign
    // heuristic alone sent `/mode +local +m` as flags against the CURRENT buffer (#724). Same
    // disambiguation /part and /topic use: a channel wins only when one by that name is open,
    // so real flags (`+m`, `-nt`) are untouched — no buffer is ever called that.
    const looksLikeFlagsOnly = /^[+-]/.test(rest[0]) && !isChannelArgAmbiguous(rest[0], networkId);
    if (looksLikeFlagsOnly && isChannelTarget(target)) {
      return sendRaw(networkId, target, `MODE ${target} ${rest.join(' ')}`, line);
    }
    return sendRaw(networkId, target, `MODE ${argLine}`, line);
  }

  // `/disconnect` is the word people reach for when a network is stuck in a
  // reconnect loop, and until #785 it fell through to the raw-line default —
  // so it went out as an unknown IRC command (and during a backoff, nowhere at
  // all). It means the same thing as /quit here: stop this network.
  function cmdDisconnect(
    networkId: number,
    target: string,
    argLine: string,
    verb: 'disconnect' | 'quit',
  ): boolean {
    // Route through the intentional-disconnect path (POST .../disconnect →
    // ircManager.stopNetwork → client.quit()), which sets irc-framework's
    // requested_disconnect flag. Sending a raw QUIT line instead leaves that
    // flag unset, so the socket close looks unexpected and auto-reconnects.
    // With no reason given, send none so the server falls back to its
    // default quit message (DEFAULT_QUIT_MESSAGE) — the same line used for
    // an auto-disconnect.
    const reason = argLine || undefined;
    networks.disconnect(networkId, reason).catch((err) => {
      localInfo(networkId, target, `/${verb} failed: ${err.message || 'could not disconnect'}`);
    });
    return true;
  }

  function cmdReconnect(networkId: number, target: string): boolean {
    // restartNetwork is idempotent: it works whether the network is still
    // connected, mid-reconnect, or fully stopped after /quit.
    networks.reconnect(networkId).catch((err) => {
      localInfo(networkId, target, `/reconnect failed: ${err.message || 'could not reconnect'}`);
    });
    return true;
  }

  function cmdList(networkId: number, argLine: string): boolean {
    // Open the channel-list browser (the same surface as the network context
    // menu) rather than piping a raw LIST into the buffer (#335). The modal
    // self-fetches on open; an argument pre-seeds its filter via the chanlist
    // store, which the modal reads as its initial query.
    const q = argLine.trim();
    if (q) chanlist.setQuery(networkId, q);
    channelListModal.open(networkId);
    return true;
  }

  function cmdJitsi(line: string, networkId: number, target: string): boolean {
    if (isServer.value) {
      localInfo(networkId, target, 'usage: /jitsi — run inside a channel or DM');
      return true;
    }
    const own = settings.effective('chat.jitsi_url');
    const url = jitsiRoomUrl(randomRoomId(), own, config.jitsiUrl);
    if (!url) {
      localInfo(networkId, target, `your Jitsi server setting is not a URL: ${String(own)}`);
      return true;
    }
    return ackedSend({ type: 'send', networkId, target, text: url }, url, {
      networkId,
      target,
      line,
    });
  }

  function cmdDeop(line: string, networkId: number, target: string, rest: string[]): boolean {
    return modeShortcut(networkId, target, rest, '-', 'o', 'usage: /deop [#chan] <nick…>', line);
  }

  function cmdVoice(line: string, networkId: number, target: string, rest: string[]): boolean {
    return modeShortcut(networkId, target, rest, '+', 'v', 'usage: /voice [#chan] <nick…>', line);
  }

  function cmdDevoice(line: string, networkId: number, target: string, rest: string[]): boolean {
    return modeShortcut(networkId, target, rest, '-', 'v', 'usage: /devoice [#chan] <nick…>', line);
  }

  function cmdHalfop(line: string, networkId: number, target: string, rest: string[]): boolean {
    return modeShortcut(networkId, target, rest, '+', 'h', 'usage: /halfop [#chan] <nick…>', line);
  }

  function cmdDehalfop(line: string, networkId: number, target: string, rest: string[]): boolean {
    return modeShortcut(
      networkId,
      target,
      rest,
      '-',
      'h',
      'usage: /dehalfop [#chan] <nick…>',
      line,
    );
  }

  function cmdBan(line: string, networkId: number, target: string, rest: string[]): boolean {
    return modeShortcut(networkId, target, rest, '+', 'b', 'usage: /ban [#chan] <nick|mask>', line);
  }

  function cmdUnban(line: string, networkId: number, target: string, rest: string[]): boolean {
    return modeShortcut(networkId, target, rest, '-', 'b', 'usage: /unban [#chan] <mask>', line);
  }

  function cmdQuiet(line: string, networkId: number, target: string, rest: string[]): boolean {
    if (quietUnavailable(networkId, target)) return true;
    return modeShortcut(
      networkId,
      target,
      rest,
      '+',
      'q',
      'usage: /quiet [#chan] <nick|mask>',
      line,
    );
  }

  function cmdUnquiet(line: string, networkId: number, target: string, rest: string[]): boolean {
    if (quietUnavailable(networkId, target)) return true;
    return modeShortcut(networkId, target, rest, '-', 'q', 'usage: /unquiet [#chan] <mask>', line);
  }

  function cmdKickban(line: string, networkId: number, target: string, rest: string[]): boolean {
    // Ban first (so they can't instantly rejoin), then kick. A leading #chan
    // is optional; otherwise the current channel is used.
    let channel = isChannelTarget(target) ? target : null;
    let args = rest;
    if (isChannelArg(rest[0])) {
      channel = rest[0];
      args = rest.slice(1);
    }
    if (!channel) {
      localInfo(networkId, target, 'usage: /kickban [#chan] <nick> [reason] — no channel context');
      return true;
    }
    const nick = args[0];
    if (!nick) {
      localInfo(networkId, target, 'usage: /kickban [#chan] <nick> [reason]');
      return true;
    }
    const reason = args.slice(1).join(' ');
    const trailer = reason ? ` :${reason}` : '';
    // The ban send returns false only if the socket is closed — skip the KICK
    // so we don't half-apply against a dead connection.
    if (!sendRaw(networkId, target, `MODE ${channel} +b ${nick}`, line)) {
      return false;
    }
    return sendRaw(networkId, target, `KICK ${channel} ${nick}${trailer}`, line);
  }

  function cmdCycle(line: string, networkId: number, target: string, argLine: string): boolean {
    // Part then immediately rejoin the CURRENT channel; the whole arg line is
    // an optional part reason. Both legs go through the structured part/join
    // WS types — NOT a raw JOIN — so the persisted joined flag flips false and
    // back to true. A raw JOIN bypasses ircManager.joinChannel and would leave
    // joined=false in the DB, breaking reconnect auto-join after a cycle.
    if (!isChannelTarget(target)) {
      localInfo(networkId, target, 'usage: /cycle [reason] — run inside a channel');
      return true;
    }
    if (!sendOrToast({ type: 'part', networkId, channel: target, reason: argLine }, line)) {
      return false;
    }
    return sendOrToast({ type: 'join', networkId, channel: target }, line);
  }

  function cmdNotice(
    line: string,
    networkId: number,
    target: string,
    cmd: string,
    rest: string[],
  ): boolean {
    // Routed through the server's send_notice verb (not a raw NOTICE) so it
    // publishes a self-copy back to every tab — IRC servers don't echo your
    // own NOTICE, so a raw forward would vanish with nothing in the buffer.
    // ackedSend (not sendOrToast) so a not-connected / validation failure
    // surfaces as a toast instead of silently clearing the input — there's no
    // optimistic bubble, the server's self-publish is what renders on success.
    const who = rest[0];
    // Preserve the body's internal spacing by slicing past the target rather
    // than re-joining the \s+-split rest (mirrors /topic).
    const body = line
      .slice(1 + cmd.length)
      .trim()
      .slice(who?.length ?? 0)
      .trim();
    if (!who || !body) {
      localInfo(networkId, target, 'usage: /notice <target> <text>');
      return true;
    }
    return ackedSend({ type: 'notice', networkId, target: who, ...asked(body) }, body, {
      networkId,
      target,
      line,
    });
  }

  function cmdSlap(line: string, networkId: number, target: string, rest: string[]): boolean {
    // mIRC's classic: a CTCP ACTION with the canonical trout line, so it rides
    // the same path as /me into the current channel or DM.
    if (isServer.value) {
      localInfo(networkId, target, 'usage: /slap <nick> — run inside a channel or DM');
      return true;
    }
    const who = rest[0];
    if (!who) {
      localInfo(networkId, target, 'usage: /slap <nick>');
      return true;
    }
    const slapText = `slaps ${who} around a bit with a large trout`;
    return ackedSend({ type: 'action', networkId, target, text: slapText }, slapText, {
      networkId,
      target,
      line,
    });
  }

  function cmdSay(line: string, networkId: number, target: string, argLine: string): boolean {
    // The text, said here. What an alias (#276) reaches for to speak in the
    // buffer it was run in; typed by hand it is the text with more keystrokes,
    // except that a leading slash stays text.
    if (isServer.value) {
      localInfo(networkId, target, 'usage: /say <text> — run inside a channel or DM');
      return true;
    }
    if (!argLine) return true;
    return ackedSend({ type: 'send', networkId, target, ...asked(argLine) }, argLine, {
      networkId,
      target,
      line,
    });
  }

  function cmdFormat(
    line: string,
    networkId: number,
    target: string,
    argLine: string,
    verb: 'format' | 'f' | 'plain',
  ): boolean {
    // The text, said here, read for typed formatting whatever
    // input.auto_format says (#1610): /format reads markdown and `$` tokens,
    // /plain reads neither. Like a typed line, it can be the reply.
    if (isServer.value) {
      localInfo(networkId, target, `usage: /${verb} <text> — run inside a channel or DM`);
      return true;
    }
    if (!argLine.trim()) return true;
    const taken = takeReply();
    const sent = ackedSend(
      {
        type: 'send',
        networkId,
        target,
        ...asked(argLine, verb === 'plain' ? 'spoiler' : 'all'),
        ...(taken ? { replyTo: taken.reply.messageId } : {}),
      },
      argLine,
      { networkId, target, line, reply: taken },
    );
    if (!sent) giveBackReply(taken);
    return sent;
  }

  function cmdShrug(line: string, networkId: number, target: string, argLine: string): boolean {
    // A plain message, not an ACTION: everywhere this convention comes from
    // (Slack, Discord, mIRC scripts) /shrug SAYS the kaomoji, optionally after
    // your own text — "/shrug no idea" reads as "no idea ¯\_(ツ)_/¯".
    if (isServer.value) {
      localInfo(networkId, target, 'usage: /shrug [text] — run inside a channel or DM');
      return true;
    }
    const shrugText = shrugBody(argLine);
    return ackedSend({ type: 'send', networkId, target, ...asked(shrugText) }, shrugText, {
      networkId,
      target,
      line,
    });
  }

  // `expanded`: the line is a command an alias (#276) came to, and is run as it
  // stands. resolveAliases has been all the way down already, and what is left
  // that still names an alias is that alias's own name in its body, which is the
  // command it replaced.
  function handleCommand(
    line: string,
    networkId: number | null,
    target: string,
    expanded = false,
  ): boolean {
    const [cmd, ...rest] = line.slice(1).split(/\s+/);
    const argLine = line.slice(1 + cmd.length).trim();
    // An alias wins over a command of its name, so it is looked up first.
    if (!expanded && aliases.find(cmd)) {
      const { lines, stoppedAt, tooMany } = resolveAliases(
        line,
        aliases.aliases,
        aliasContext(networkId, target),
      );
      const name = cmd.toLowerCase();
      if (tooMany) {
        localInfo(
          networkId,
          target,
          `/${name}: not run, it comes to more than ${MAX_ALIAS_COMMANDS} commands.`,
        );
      } else if (stoppedAt) {
        localInfo(
          networkId,
          target,
          `/${name}: /${stoppedAt} not run, ${MAX_ALIAS_DEPTH} aliases deep.`,
        );
      }
      // A command that couldn't be sent means the socket is closed, and it was
      // closed for the ones before it too: this loop never yields. So the run
      // ends there and the typed line stays in the composer.
      const before = pendingCommandAcks.length;
      typedAliasLine = line;
      try {
        for (const command of lines) {
          if (!handleCommand(command, networkId, target, true)) return false;
        }
      } finally {
        typedAliasLine = null;
      }
      // Commands that went out with no ACK to wait on (a raw line, a join) can't
      // be seen failing, so the ones that can don't speak for the whole line.
      const tracked = pendingCommandAcks.slice(before);
      if (tracked.length < lines.length) for (const ack of tracked) ack.origin.partial = true;
      return true;
    }
    // Typed against the command table (lib/commands/registry.ts): every verb the
    // table names needs a case below, and every case needs a verb in the table,
    // or this file stops type-checking. Null is a word the table doesn't know.
    const verb = resolveVerb(cmd);

    // Network-agnostic commands act on global / user-wide state (the local command
    // cheatsheet, away on every network, the per-user ignore list), so they run
    // whether or not a network is active — including from the system buffer.
    // Handled before the network gate, which then narrows networkId to a number
    // for the switch below.
    switch (verb) {
      case 'commands':
        return cmdCommands(networkId, target);
      case 'away':
      case 'back':
        return cmdAway(line, networkId, target, argLine, verb);
      case 'ignore':
        return runIgnore(argLine, networkId, target);
      case 'unignore':
        return runUnignore(argLine, networkId, target);
      case 'alias':
        return runAlias(argLine, networkId, target);
      case 'unalias':
        return runAlias(
          argLine ? `-${argLine.replace(/^-/, '')}` : '',
          networkId,
          target,
          'unalias',
        );
      case 'highlight':
      case 'hilight':
        return runHighlight(argLine, networkId, target);
      case 'unhighlight':
      case 'dehilight':
        return runUnhighlight(argLine, networkId, target);
      case 'category':
      case 'cat':
        // Custom categories (#1531). They span networks, so this runs from the
        // system buffer too; only filing "this buffer" needs to be in one.
        return runCategory(argLine, networkId, target);
      case 'network':
      case 'net':
        // Network CRUD + connection control. REST-backed and async, so fire it
        // off and let it report into the buffer when it settles; the command is
        // "handled" the moment we recognize it. runNetwork catches its own errors.
        void runNetwork(argLine, networkId, target);
        return true;
      case 'set':
        // Registry-wide setting writes (#357), app-scoped like the others.
        runSet(argLine, networkId, target);
        return true;
      case 'get':
        runGet(argLine, networkId, target);
        return true;
      case 'dcc':
        // DCC download manager (#270). User-wide (transfers aren't tied to the
        // active buffer), so it runs from anywhere including the system buffer.
        // REST-backed + async, so fire-and-forget like /network; it reports into
        // the buffer when it settles.
        void runDcc(argLine, networkId, target);
        return true;
      case 'xdcc':
        // The XDCC queue (#1085). Per network, like /dcc send; `queue` alone
        // runs from anywhere.
        void runXdcc(argLine, networkId, target);
        return true;
      case 'theme':
        // Theme presets. App-scoped like /set; async like /dcc.
        void runTheme(argLine, networkId, target);
        return true;
      case 'avatars':
        // Avatar tile sets (#607). App-scoped and async like /theme.
        void runAvatars(argLine, networkId, target);
        return true;
      case 'sheep':
        // Undocumented. App-scoped; runs from anywhere, including the system buffer.
        runSheep(argLine, networkId, target);
        return true;
    }

    // Everything else acts on a specific network/buffer.
    if (networkId == null) {
      localInfo(
        null,
        target,
        `/${cmd.toLowerCase()} needs an active network — switch to a channel or DM first.`,
      );
      return true;
    }

    // Anything Lurker has no command for goes to the server as typed.
    if (verb === null) return sendRaw(networkId, target, line.slice(1), line);

    switch (verb) {
      case 'setkey':
      case 'delkey':
      case 'showkey':
      case 'keyx':
        return cmdSetkey(line, networkId, target, argLine, verb);
      case 'relay':
        // Mark/unmark/list relay bots on this network (#277). Network-scoped: a
        // relay mark is per-(network, nick), so it needs an active network.
        return runRelay(argLine, networkId, target);
      case 'react':
        return runReact(argLine, networkId, target, line);
      case 'delete':
        return runDelete(argLine, networkId, target, line);
      case 'me':
        return cmdMe(line, networkId, target, argLine);
      case 'ctcp':
        return cmdCtcp(line, networkId, target, rest);
      case 'ping':
        return cmdPing(line, networkId, target, rest);
      case 'msg':
      case 'query':
        return cmdMsg(line, networkId, target, rest);
      case 'ns':
      case 'cs':
        return cmdNs(line, networkId, target, cmd, argLine);
      case 'join':
      case 'j':
        return cmdJoin(line, networkId, rest);
      case 'part':
      case 'leave':
      case 'p':
        return cmdPart(line, networkId, target, cmd, rest, argLine);
      case 'close':
        // Close the current buffer. For channels this also PARTs; for DMs it
        // just hides the buffer. Server pseudo-buffers can't be closed.
        return sendOrToast({ type: 'close-buffer', networkId, target }, line);
      case 'clear':
        return cmdClear(line, networkId, target, argLine);
      case 'merge':
        return cmdMerge(networkId, target, argLine);
      case 'export':
        return cmdExport(networkId, target, argLine);
      case 'retention':
        return cmdRetention(line, networkId, target, argLine);
      case 'raw':
      case 'quote':
        return sendRaw(networkId, target, argLine, line);
      case 'accept': {
        // Caller ID (#206): /accept alice bob -carol → ACCEPT alice,bob,-carol.
        // The wire wants one comma list (a second word is ignored), and no
        // argument asks for the list, as irssi's /accept does.
        const nicks = rest.join(',').split(',').filter(Boolean).join(',');
        return sendRaw(networkId, target, nicks ? `ACCEPT ${nicks}` : 'ACCEPT *', line);
      }
      case 'nickmeta':
        return cmdNickmeta(networkId, target, argLine);
      case 'metadata':
      case 'avatar':
      case 'color':
      case 'tz':
      case 'displayname':
        return cmdMetadata(line, networkId, target, argLine, verb);
      case 'save':
        // Keep the password just given to NickServ as the network's login
        // (#1412). The server holds the offer and answers in this buffer.
        return sendOrToast({ type: 'save-login', networkId, issuingTarget: target }, line);
      case 'flushq':
        return cmdFlushq(line, networkId, target);
      case 'whois':
        return cmdWhois(networkId, target, rest);
      case 'kick':
        return cmdKick(line, networkId, target, rest);
      case 'rename':
        return cmdRename(line, networkId, target, rest);
      case 'invite':
        return cmdInvite(line, networkId, target, rest);
      case 'topic':
        return cmdTopic(line, networkId, target, cmd, rest, argLine);
      case 'channel':
      case 'chan':
        return cmdChannel(networkId, target, rest, verb);
      case 'nick': {
        const newNick = rest[0];
        if (!newNick) {
          localInfo(networkId, target, 'usage: /nick <newnick>');
          return true;
        }
        return sendRaw(networkId, target, `NICK ${newNick}`, line);
      }
      case 'mode':
        return cmdMode(line, networkId, target, rest, argLine);
      case 'disconnect':
      case 'quit':
        return cmdDisconnect(networkId, target, argLine, verb);
      case 'reconnect':
        return cmdReconnect(networkId, target);
      case 'list':
        return cmdList(networkId, argLine);
      case 'jitsi':
      case 'talk':
        return cmdJitsi(line, networkId, target);
      case 'op':
        return modeShortcut(networkId, target, rest, '+', 'o', 'usage: /op [#chan] <nick…>', line);
      case 'deop':
        return cmdDeop(line, networkId, target, rest);
      case 'voice':
        return cmdVoice(line, networkId, target, rest);
      case 'devoice':
        return cmdDevoice(line, networkId, target, rest);
      case 'halfop':
        return cmdHalfop(line, networkId, target, rest);
      case 'dehalfop':
        return cmdDehalfop(line, networkId, target, rest);
      case 'ban':
        return cmdBan(line, networkId, target, rest);
      case 'unban':
        return cmdUnban(line, networkId, target, rest);
      case 'quiet':
        return cmdQuiet(line, networkId, target, rest);
      case 'unquiet':
        return cmdUnquiet(line, networkId, target, rest);
      case 'kickban':
        return cmdKickban(line, networkId, target, rest);
      case 'cycle':
      case 'hop':
        return cmdCycle(line, networkId, target, argLine);
      case 'notice':
        return cmdNotice(line, networkId, target, cmd, rest);
      case 'slap':
        return cmdSlap(line, networkId, target, rest);
      case 'say':
        return cmdSay(line, networkId, target, argLine);
      case 'format':
      case 'f':
      case 'plain':
        return cmdFormat(line, networkId, target, argLine, verb);
      case 'shrug':
        return cmdShrug(line, networkId, target, argLine);
      // Info/query commands. These already function via the raw fallback now that
      // unhandled server numerics surface in the server buffer (#269) — listing
      // them explicitly uppercases the verb, documents them in /commands, and gives a
      // single home for any future per-command argument handling. Each forwards
      // its IRC verb plus whatever args were typed (server/target/mask/nick…); a
      // missing-arg server error (e.g. bare /whowas) now surfaces on its own.
      case 'time':
      case 'version':
      case 'motd':
      case 'names':
      case 'who':
      case 'whowas':
      case 'admin':
      case 'info':
      case 'lusers':
      case 'links':
      case 'map':
      case 'stats':
      case 'userhost':
      case 'ison':
      // `/help` queries the network's own HELP system (704/705/706 render in the
      // server buffer like any other server reply); the local slash-command
      // cheatsheet lives under `/commands` below (#316).
      case 'help': {
        const rawVerb = cmd.toUpperCase();
        return sendRaw(networkId, target, argLine ? `${rawVerb} ${argLine}` : rawVerb, line);
      }
      default: {
        // Unreachable while the switches and the table agree.
        const unhandled: never = verb;
        return unhandled;
      }
    }
  }

  return {
    handleCommand,
    localInfo,
    aliasContext,
    lookupSetting,
    settingExposed,
    takeCommandAcks,
    chatMessagesSent: () => chatMessagesSent,
    clearCommandAcks: () => {
      pendingCommandAcks = [];
    },
  };
}
