// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Ref } from 'vue';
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
import {
  splitSetArgs,
  splitScopeFlag,
  coerceSettingValue,
  formatSettingValue,
} from '../lib/commands/settings.js';
import type { SetWhere } from '../lib/commands/settings.js';
import { settingHere } from '../lib/scopedSetting.js';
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
import { parseNameCommand } from '../lib/commands/bufferName.js';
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
import {
  ignoresClear,
  useBuffersStore,
  type Buffer,
  type BufferMessage,
  holdFocus,
  idFor,
} from '../stores/buffers.js';
import { orderByTime } from '../lib/messageOrder.js';
import { useReactionsStore } from '../stores/reactions.js';
import { useRedactionsStore } from '../stores/redactions.js';
import type { PendingReply } from '../stores/replies.js';
import { formatBytes } from '../utils/formatBytes.js';
import { MAX_REACTION_GRAPHEMES, isValidReactionValue } from '../../../shared/reactions.js';
import { useSettingsStore } from '../stores/settings.js';
import type { SettingScopeTarget, SettingSource } from '../stores/settings.js';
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
import { useBufferNumbersStore, type BufferNumberAnswer } from '../stores/bufferNumbers.js';
import { GO_USAGE, parseGoCommand, parseNumberCommand } from '../lib/commands/number.js';
import { setEmojiPanelOpen } from './useComposerOverlay.js';
import { virtualConfig } from '../lib/virtualBuffers.js';
import { useHighlightRulesStore, type HighlightRule } from '../stores/highlightRules.js';
import { useAliasesStore } from '../stores/aliases.js';
import {
  MAX_ALIAS_COMMANDS,
  MAX_ALIAS_DEPTH,
  resolveAliases,
  type AliasContext,
} from '../../../shared/aliases.js';
import { aliasListLines, parseAliasArgs } from '../lib/commands/alias.js';
import {
  holdAlias,
  stopAliasWait,
  waitSeconds,
  type WaitingAlias,
} from '../lib/commands/aliasWait.js';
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
import { socketSend, socketSendWithAck, flushOutbox, type AckResult } from './useSocket.js';
import { isChatLine } from '../lib/outbox.js';
import type { MarkupLevel } from '../../../shared/formatMarkup.js';
import { parseAwayFlag } from '../utils/awayFlag.js';
import { reactionFromInput } from '../utils/emojiShortcodes.js';
import type { NickColorsAPI } from './useNickColors.js';

export const COMMANDS_SEEN_SETTING = 'hints.commands_seen';

export type TakenReply = { key: string; reply: PendingReply };

/** What the slash commands need of the composer they are typed in. */
export interface SlashCommandHost {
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
  const bufferNumbers = useBufferNumbersStore();
  const highlightRules = useHighlightRulesStore();
  const aliases = useAliasesStore();
  const chanlist = useChanlistStore();
  const nickMetadata = useNickMetadataStore();
  const channelListModal = useChannelListModal();
  const channelModal = useChannelModal();
  const {
    themeImportInputEl,
    nickColors,
    toastSendFailure,
    takeReply,
    giveBackReply,
    shrugBody,
    asked,
  } = host;

  // Globals first (scope null), then the network's own. Indexes match the /ignore
  // listing, so /unignore <n> resolves the right rule and scope.
  function combinedIgnores(
    networkId: number | null,
  ): { entry: IgnoreEntry; scope: number | null }[] {
    const globals = ignores.global.map((entry) => ({ entry, scope: null as number | null }));
    // The app-scoped system buffer has no network: globals only.
    if (networkId == null) return globals;
    const own = ignores
      .masksFor(networkId)
      .map((entry) => ({ entry, scope: networkId as number | null }));
    return [...globals, ...own];
  }

  // Same order as combinedIgnores, so /unhighlight <n> matches the listed index.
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

  // A local, non-persisted info line. No id, so pushMessage's replay guard does
  // not trip. networkId null targets the app-scoped system buffer (#355).
  function localInfo(networkId: number | null, target: string, lineText: string): void {
    buffers.pushMessage({
      networkId,
      target,
      type: 'motd',
      text: lineText,
      time: new Date().toISOString(),
    });
  }

  // `/export` (#1335). The build can take minutes; the result also waits in
  // Settings › Data, where a tab reloaded meanwhile finds it.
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
      say('export: nothing to export here. /export all takes every network.');
      return;
    } else if (scope === 'network') {
      request = { scope, networkId };
    } else {
      const buf = buffers.findByTarget(networkId, target) as { id?: number } | null;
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

  // "*zzz*  [global]  NICKS  #chan  [except]"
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

  function formatIgnoreEntry(entry: IgnoreEntry, idx: number, global = false): string {
    return `  ${idx}. ${summarizeIgnoreEntry(entry, global)}`;
  }

  // "QUACK! | whole word | #chan"
  function summarizeHighlightEntry(entry: HighlightRule, global = false): string {
    const subject = entry.mask ? `${entry.mask} (mask)` : (entry.pattern ?? '*');
    const parts = [subject];
    if (global) parts.push('global');
    parts.push(...highlightRuleDetailParts(entry));
    return joinMeta(parts);
  }

  function formatHighlightEntry(entry: HighlightRule, idx: number, global = false): string {
    return `  ${idx}. ${summarizeHighlightEntry(entry, global)}`;
  }

  /**
   * Whether a command argument names a channel. The completion sigil tests stay
   * `#`-only: widening them would pop a channel picker on any `+` in prose.
   */
  function isChannelArg(t: string | undefined): boolean {
    return isChannelTarget(t);
  }

  /**
   * For commands whose first argument may be free text (`/part [reason]`,
   * `/topic [text]`). `#` always addresses a channel; `&`, `+` and `!` only when the
   * network has that channel open, so `/part +brb` parts here with reason "+brb".
   */
  function isChannelArgAmbiguous(t: string | undefined, networkId: number | null): boolean {
    if (!t) return false;
    if (t.startsWith('#')) return true;
    if (!isChannelTarget(t)) return false;
    return !!buffers.findByTarget(networkId, t);
  }

  // The channel defaults to the current buffer; a leading #chan overrides it.
  // Lines are split by the network's MODES limit (3 before its 005 arrives).
  // Bare nicks for +b/+q go verbatim: ircds complete them to `nick!*@*`.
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
    // A completed nick leaves a trailing space, which is not another nick.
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

  // +q is solanum's quiet list but the owner rank on InspIRCd and Unreal, so
  // refuse unless q is a list mode. Before the 005 arrives there is nothing to
  // check, and the command goes through.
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

  // The last line of speech the message list shows, as MessageList renderRows has
  // it: ordered by time, not id (a line fetched later holds a newer id, #1290),
  // skipping lines above the /clear marker or hidden by an ignore rule. A hard
  // hide added there belongs here.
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
      // BufferMessage carries these as untyped extra fields.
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

  // Scrolled back past the ring (#1711), the newest lines are not held. The
  // command itself brings them back (commitInput), so a retry finds the right one.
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
    // If the last line from someone else cannot take a reaction, say why instead
    // of reaching back to an older line.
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

  // Returns false if the socket is not open, so the caller can keep the typed
  // text in the input.
  function sendOrToast(payload: Record<string, unknown>, body: string): boolean {
    const ok = socketSend(payload);
    if (!ok) toastSendFailure('disconnected', body);
    return ok;
  }

  // issuingTarget is the buffer where the server reports an error that names no
  // channel or nick (#816).
  function sendRaw(networkId: number, target: string, ircLine: string, typed: string): boolean {
    return sendOrToast({ type: 'raw', networkId, issuingTarget: target, line: ircLine }, typed);
  }

  // Chat messages slash commands have put on the wire this session. submit reads
  // it before and after handleCommand to tell a send from a command for the scroll
  // rule (#628). A counter, not a flag, so there is no reset to sequence.
  let chatMessagesSent = 0;

  // The ACK of each command that put something on the wire; more than one only
  // for an alias (#276). submit() takes these after commitInput: a restore inside
  // ackedSend could land before commitInput clears the composer.
  interface CommandAck {
    promise: Promise<AckResult>;
    origin: CommandOrigin;
  }
  // `reply`: the pending reply (#993) the line was sent as, given back if the send fails.
  interface CommandOrigin {
    networkId: number;
    target: string;
    line: string;
    reply?: TakenReply | null;
    /** An alias (#276) ran other commands beside this one, which no ACK answers for. */
    partial?: boolean;
  }
  let pendingCommandAcks: CommandAck[] = [];

  // The alias line being run: a failed send hands back what was typed
  // (`/greet bob`), not the command it expanded to.
  let typedAliasLine: string | null = null;

  // True while commands run off a `/wait` timer (#1731), not off the composer.
  let afterWait = false;
  // And the reader has left the buffer they were in when the wait began.
  let stayingPut = false;

  // The buffer the command is for, not the one on screen: a command after a
  // `/wait` runs wherever the reader has gone since.
  function onServer(target: string): boolean {
    return target.startsWith(':server:');
  }

  // The reply pending in the composer belongs to what is typed there, not to a
  // command that comes off a timer.
  function replyTaken(): TakenReply | null {
    return afterWait ? null : takeReply();
  }

  // Runs an alias's commands from `from`. A `/wait` hands the rest to a timer.
  // Returns the index of the command whose send failed, which ends the run, or -1.
  // `typed` is the alias line as typed, to fill in again after a wait.
  // An alias run stops at the first command the socket refuses, and its typed
  // line stays in the composer to be run again. A chat line held for a socket
  // that is down would go out later all the same, and again on that second
  // run, so inside a run nothing is held.
  let aliasRunning = 0;
  function runAliasLines(
    name: string,
    typed: string,
    lines: string[],
    from: number,
    networkId: number | null,
    target: string,
  ): number {
    aliasRunning += 1;
    try {
      return runAliasLinesNow(name, typed, lines, from, networkId, target);
    } finally {
      aliasRunning -= 1;
    }
  }

  function runAliasLinesNow(
    name: string,
    typed: string,
    lines: string[],
    from: number,
    networkId: number | null,
    target: string,
  ): number {
    for (let i = from; i < lines.length; i++) {
      const [cmd, arg, ...more] = lines[i]!.slice(1).split(/\s+/);
      const verb = resolveVerb(cmd ?? '');
      const waits = (verb === 'wait' || verb === 'sleep') && arg?.toLowerCase() !== 'stop';
      if (!waits) {
        if (!handleCommand(lines[i]!, networkId, target, true)) return i;
        continue;
      }
      const seconds = more.length ? null : waitSeconds(arg);
      const left = lines.length - i - 1;
      if (seconds === null) {
        // Not run on without the pause: the pause is what keeps it from flooding.
        localInfo(
          networkId,
          target,
          `/${name} stopped at "${lines[i]}": /wait takes a number of seconds.` +
            (left ? ` ${notRun(left)}.` : ''),
        );
        return -1;
      }
      if (!left) return -1;
      const view = networks.activeKey;
      // Once the reader has left, the rest of the run leaves the view alone,
      // however many waits it has and wherever they settle.
      const leftBefore = stayingPut;
      const held = {
        name,
        networkId,
        target,
        left,
        bufferId: networkId == null ? undefined : idFor(networkId, target),
      };
      holdAlias(held, seconds, () => {
        const home = homeOf(held);
        // Their ACKs are nobody's to take: submit() has long returned. A failed
        // send has toasted already.
        const before = pendingCommandAcks.length;
        afterWait = true;
        // The reader has gone elsewhere: the commands still run, and none of
        // them moves the view (`/msg`, `/join`, `/go`).
        stayingPut = leftBefore || networks.activeKey !== view;
        try {
          // Filled in again: `$channel` and `$nick` are what they are now (a DM
          // whose nick changed). Not if the aliases changed shape meanwhile.
          const again = resolveAliases(
            typed,
            aliases.aliases,
            aliasContext(home.networkId, home.target),
          ).lines;
          const now = again.length === lines.length ? again : lines;
          const rest = () => runAliasLines(name, typed, now, i + 1, home.networkId, home.target);
          const failed = stayingPut ? holdFocus(rest) : rest();
          if (failed !== -1) {
            localInfo(
              home.networkId,
              home.target,
              `/${name} stopped: ${notRun(lines.length - failed)}.`,
            );
          }
        } finally {
          afterWait = false;
          stayingPut = false;
          pendingCommandAcks.splice(before);
        }
      });
      return -1;
    }
    return -1;
  }

  // Where a waiting run's commands go: its buffer by id, under whatever name it
  // has now (a DM follows a nick change). A buffer since closed keeps the name
  // it had, which is what `/part; /wait 1; /join $channel` relies on.
  function homeOf(run: WaitingAlias): { networkId: number | null; target: string } {
    const buf = run.bufferId == null ? null : buffers.byId(run.bufferId);
    return buf
      ? { networkId: buf.networkId, target: buf.target }
      : { networkId: run.networkId, target: run.target };
  }

  // Said in the buffer the stopped run was for.
  function reportStopped(run: WaitingAlias | null): void {
    if (!run) return;
    const home = homeOf(run);
    localInfo(home.networkId, home.target, `/${run.name} stopped: ${notRun(run.left)}.`);
  }

  function notRun(count: number): string {
    return `${count} ${count === 1 ? 'command' : 'commands'} not run`;
  }

  // A function, not a bare read: TypeScript narrows the `let` to `[]` at the reset
  // in submit() and does not widen it across the await.
  function takeCommandAcks(): CommandAck[] {
    const acks = pendingCommandAcks;
    pendingCommandAcks = [];
    return acks;
  }

  // `origin` is the buffer the command was typed in plus the line as typed, not
  // the payload's target, so a failure can hand the whole line back.
  function ackedSend(
    payload: Record<string, unknown>,
    body: string,
    origin?: CommandOrigin,
  ): boolean {
    // A chat line for a network that is down is neither sent nor held.
    if (
      isChatLine(payload) &&
      !networks.takesChat(payload.networkId as number | null, String(payload.target ?? ''))
    ) {
      toastSendFailure('not-connected', body);
      return false;
    }
    const pending = aliasRunning
      ? socketSendWithAck(payload, { hold: false })
      : socketSendWithAck(payload);
    if (!pending) {
      toastSendFailure('disconnected', body);
      return false;
    }
    // 'notice' is not counted: it puts nothing in the buffer the command was run from.
    if (payload.type === 'send' || payload.type === 'action') chatMessagesSent += 1;
    const settled = pending.then((result) => {
      if (!result.ok && !result.quiet) toastSendFailure(result.error ?? 'unknown', body);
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

  // /category (#1531). Checked against the store before anything is sent.
  // Returns false when nothing went out, so the line stays.
  // A buffer as the quick switcher names it: `libera/#ops`.
  function switcherName(buf: Buffer): string {
    const virtual = virtualConfig(buf.key);
    if (virtual) return `${virtual.label}/${virtual.switcherLabel}`;
    const network = networks.networkById(buf.networkId as number)?.name || `net:${buf.networkId}`;
    return `${network}/${buf.target.startsWith(':server:') ? '[server]' : buf.target}`;
  }

  // Numbered buffers (#1734). The server's echo is what changes the numbers.
  function runNumber(argLine: string, networkId: number | null, target: string): boolean {
    const cmd = parseNumberCommand(argLine);
    const reply = (msg: string) => localInfo(networkId, target, msg);
    if (cmd.kind === 'error') {
      reply(cmd.message);
      return true;
    }
    if (cmd.kind === 'list') {
      const rows = bufferNumbers.entries.flatMap((e) => {
        const buf = buffers.byId(e.bufferId);
        return buf ? [`  ${e.number}  ${switcherName(buf)}`] : [];
      });
      if (!rows.length) reply('no numbered buffers yet. /number <n> numbers this one.');
      else for (const row of [`numbered buffers (${rows.length}):`, ...rows]) reply(row);
      return true;
    }
    const here = buffers.findByTarget(networkId, target);
    if (here?.id == null) {
      reply('/number: this buffer cannot be numbered yet.');
      return true;
    }
    // Asked whatever the store holds, and reported from the server's answer:
    // an earlier change may still be on its way, and the server can refuse.
    const asked = bufferNumbers.set(here.id, cmd.kind === 'set' ? cmd.number : null);
    if (!asked) {
      reply('/number: not connected to the server, nothing changed.');
      return false;
    }
    void asked.then((result) => {
      if (!result.ok) {
        reply(
          result.error === 'buffer-closed'
            ? '/number: this buffer is closed, so it takes no number.'
            : result.error === 'timeout' || result.error === 'disconnected'
              ? '/number: no answer from the server. /number list shows what it kept.'
              : `/number: the server refused (${result.error ?? 'unknown'}).`,
        );
        return;
      }
      const { number, had, takenFrom } = result.data as BufferNumberAnswer;
      if (number === null) {
        reply(
          had === null
            ? 'this buffer has no number. /number <n> gives it one, /go <n> jumps to it.'
            : `this buffer is no longer number ${had}.`,
        );
        return;
      }
      if (had === number) {
        reply(`this buffer is already number ${number}.`);
        return;
      }
      const holder = takenFrom == null ? null : buffers.byId(takenFrom);
      reply(
        `this buffer is now number ${number}` +
          (holder ? `, taken from ${switcherName(holder)}.` : '.'),
      );
    });
    return true;
  }

  function runGo(argLine: string, networkId: number | null, target: string): boolean {
    const number = parseGoCommand(argLine);
    if (number === null) {
      localInfo(networkId, target, GO_USAGE);
      return true;
    }
    const id = bufferNumbers.bufferIdFor(number);
    const buf = id === null ? null : buffers.byId(id);
    if (!buf) {
      localInfo(networkId, target, `/go: no buffer is number ${number}. /number list`);
      return true;
    }
    buffers.activate(buf.networkId, buf.target);
    return true;
  }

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
    // A string return is the reason there is no buffer.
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

  // /dcc (#270). User-wide, so networkId is null from the system buffer.
  async function runDcc(argLine: string, networkId: number | null, target: string): Promise<void> {
    // Read before the first await, which outlives the held focus.
    const stay = stayingPut;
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
    if (cmd.kind === 'send') {
      if (networkId == null) {
        localInfo(networkId, target, '/dcc send: run this from a network buffer');
        return;
      }
      // Without -passive, the server still goes passive when it can't listen (#1154).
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
    // Chat verbs ride a network's connection, so they cannot run from the system buffer.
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
          // The `=nick` buffer comes with the server's first notice.
          if (!stay) buffers.openDm(networkId, `=${cmd.nick}`);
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
    // Asks again for a queued pack that ended without its file, at the front of
    // its bot's queue (#1085).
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
    // accept / reject / cancel: the parser guarantees a numeric id.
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

  // /xdcc (#1085), in EasyXdcc's verbs. The bot's DM gets the stored lines saying
  // what happened, so the reply here is a short receipt.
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

  // Per bot, its packs in queue order, the one in flight first.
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

  // "#3  movie.mkv  receiving  alice  42%"
  function dccListRow(t: DccTransfer): string[] {
    const pct = t.advertised_size > 0 ? `${percentReceived(t)}%` : '';
    const peer = t.direction === 'send' ? `to ${t.peer_nick}` : `from ${t.peer_nick}`;
    return [`#${t.id}`, t.filename, t.state, peer, pct];
  }

  function dccFileRow(f: DccFile): string[] {
    return [
      `#${f.id}`,
      f.name,
      formatBytes(f.size),
      f.peer_nick ? `from ${f.peer_nick}` : f.origin,
    ];
  }

  function runSheep(argLine: string, networkId: number | null, target: string): void {
    // Undocumented. The flock is a synced setting (stores/sheep.ts), so each
    // change is a settings write, reported when it lands.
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
    // NOCASE (ASCII-only), so a wider fold would make `save` overwrite an existing
    // theme for a name the server considers new.
    // Built-in ids double as aliases; 'dark'/'light' are reserved names.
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
        // The dangling pointer resets to its own slot's default.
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
    // Pattern and mask are checked separately: a rule can carry both.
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

  function resolveNetwork(nameOrId: string): Network | null {
    const lower = nameOrId.toLowerCase();
    const byName = networks.networks.find((n) => n.name.toLowerCase() === lower);
    if (byName) return byName;
    const id = Number(nameOrId);
    return Number.isInteger(id) ? networks.networkById(id) : null;
  }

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

  // Returns the clamped 1-based position where the network landed.
  async function moveNetwork(net: Network, position: number): Promise<number> {
    const ids = networks.networks.map((n) => n.id).filter((id) => id !== net.id);
    const index = Math.min(position - 1, ids.length);
    ids.splice(index, 0, net.id);
    await networks.reorder(ids);
    return index + 1;
  }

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
        // create() also connects, server-side.
        reply(`added ${net.name} — ${cmd.input.host}:${cmd.input.port}${tls}, connecting…`);
        // The certificate is minted before that dial, so it is already on the wire.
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
          // `return await`: a bare returned promise settles after the try block exits
          // and its rejection would skip the catch below.
          return await runNetworkCert(cmd.action, net, reply);
      }
    } catch (err) {
      reply(`/network ${cmd.kind} failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  }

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
      // No fingerprint argument: services read it from the connection, which
      // works whichever digest the network wants.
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

  // Networks differ in the digest they accept: Libera SHA-512 only, ergo and
  // most Atheme SHA-256, older ratbox-family SHA-1.
  function printFingerprints(cert: ClientCertDigest, reply: (msg: string) => void): void {
    reply(`  sha512 ${cert.sha512}`);
    reply(`  sha256 ${cert.sha256}`);
    reply(`  sha1   ${cert.sha1}`);
  }

  // settingExposed drops keys whose category is absent from CATEGORIES (e.g. the
  // auto-synced system.timezone). A key drawn by a bespoke section is listed under
  // that section's pane.
  function commandCategory(opt: SettingOption): string {
    return COMMAND_CATEGORY_HOME[opt.category] ?? opt.category;
  }

  function settingExposed(opt: SettingOption): boolean {
    return (
      CATEGORIES.some((c) => c.id === commandCategory(opt)) &&
      // Same visibility rule as the settings pane; `requiresFeature` keys have no server behind them.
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

  // Passkeys, push subscriptions and drag-to-reorder are not registry-driven
  // and stay GUI-only (#357).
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

  // What `-buffer` / `-network` names from where the command was typed, with the
  // words the reply uses for it.
  function scopeTargetHere(
    where: SetWhere,
    networkId: number | null,
    target: string,
  ): { target: SettingScopeTarget; label: string } | { error: string } {
    if (where === 'network') {
      const net = networks.networks.find((n) => n.id === networkId);
      if (!net) return { error: 'this buffer is on no network' };
      return { target: { networkId: net.id }, label: `the network ${net.name}` };
    }
    const bufferId = idFor(networkId, target);
    if (bufferId == null) return { error: 'this buffer has no settings of its own yet' };
    return { target: { bufferId }, label: 'this buffer' };
  }

  // Keys that can be set for `where`, with what each is here.
  function listScopedSettings(where: SetWhere, networkId: number | null, target: string): void {
    const scope = { networkId, bufferId: idFor(networkId, target) };
    const opts = REGISTRY.filter(
      (o) => settingExposed(o) && (where === 'network' ? !!o.scope : o.scope === 'buffer'),
    );
    localInfo(
      networkId,
      target,
      `settings for one ${where} — /set -${where} <key> <value>, /unset -${where} <key>:`,
    );
    const rows = opts.map((o) => [
      `  ${o.key}`,
      formatSettingValue(o, settingHere(o.key, scope)),
      sourceNote(settings.sourceFor(o.key, scope)),
    ]);
    for (const line of formatColumns(rows)) localInfo(networkId, target, line);
  }

  function sourceNote(source: SettingSource): string {
    if (source === 'buffer') return '(this buffer)';
    if (source === 'network') return '(this network)';
    return '';
  }

  function runSet(argLine: string, networkId: number | null, target: string): void {
    const reply = (msg: string) => localInfo(networkId, target, msg);
    const { where, rest } = splitScopeFlag(argLine);
    const args = splitSetArgs(rest);
    if (args.kind === 'list') {
      return where ? listScopedSettings(where, networkId, target) : listSettings(networkId, target);
    }
    const opt = lookupSetting(args.key);
    if (!opt) return reply(`/set: unknown setting "${args.key}" — /set lists available keys`);
    const flag = where ? `-${where} ` : '';
    if (args.kind === 'keyonly') {
      // A bare `/set key ` trims down to this branch, so a text key's empty value needs `""`.
      const empty = opt.type === 'string' || opt.type === 'string-list' ? '; "" to empty it' : '';
      return reply(
        `usage: /set ${flag}${opt.key} <value>  (or /get ${opt.key} to read it${empty})`,
      );
    }
    const coerced = coerceSettingValue(opt, args.rawValue);
    if (!coerced.ok) return reply(`/set: ${coerced.error}`);
    const shown = formatSettingValue(opt, coerced.value);
    const failed = (err: unknown) =>
      reply(`/set failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    if (!where) {
      settings
        .setValue(opt.key, coerced.value)
        .then(() => reply(`set ${opt.key} = ${shown}`))
        .catch(failed);
      return;
    }
    const refused = scopeRefusal(opt, where);
    if (refused) return reply(`/set: ${refused}`);
    const here = scopeTargetHere(where, networkId, target);
    if ('error' in here) return reply(`/set: ${here.error}`);
    settings
      .patchScoped(here.target, { [opt.key]: coerced.value })
      .then(() => reply(`set ${opt.key} = ${shown} for ${here.label}`))
      .catch(failed);
  }

  function scopeRefusal(opt: SettingOption, where: SetWhere): string | null {
    if (!opt.scope) return `${opt.key} has one value everywhere`;
    if (where === 'buffer' && opt.scope !== 'buffer') {
      return `${opt.key} can be set for a network, not for one buffer`;
    }
    return null;
  }

  function runUnset(argLine: string, networkId: number | null, target: string): void {
    const reply = (msg: string) => localInfo(networkId, target, msg);
    const { where, rest } = splitScopeFlag(argLine);
    const parts = rest.trim().split(/\s+/).filter(Boolean);
    if (parts.length !== 1) return reply('usage: /unset [-buffer|-network] <key>');
    const opt = lookupSetting(parts[0]);
    if (!opt) return reply(`/unset: unknown setting "${parts[0]}" — /set lists available keys`);
    const failed = (err: unknown) =>
      reply(`/unset failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    if (!where) {
      settings
        .reset(opt.key)
        .then(() =>
          reply(`${opt.key} = ${formatSettingValue(opt, settings.effective(opt.key))} (default)`),
        )
        .catch(failed);
      return;
    }
    const refused = scopeRefusal(opt, where);
    if (refused) return reply(`/unset: ${refused}`);
    const here = scopeTargetHere(where, networkId, target);
    if ('error' in here) return reply(`/unset: ${here.error}`);
    const scope = { networkId, bufferId: idFor(networkId, target) };
    settings
      .patchScoped(here.target, {}, [opt.key])
      .then(() =>
        reply(
          `${opt.key} = ${formatSettingValue(opt, settingHere(opt.key, scope))} here, no longer set for ${here.label}`,
        ),
      )
      .catch(failed);
  }

  function runGet(argLine: string, networkId: number | null, target: string): void {
    const reply = (msg: string) => localInfo(networkId, target, msg);
    const parts = argLine.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return reply('usage: /get <key>  (/set lists available keys)');
    if (parts.length > 1) return reply('usage: /get <key>  (one key at a time)');
    const opt = lookupSetting(parts[0]);
    if (!opt) return reply(`/get: unknown setting "${parts[0]}" — /set lists available keys`);
    // Where the command was typed: a value set for this buffer or its network
    // is the one in effect here (#1768).
    const scope = { networkId, bufferId: idFor(networkId, target) };
    const source = settings.sourceFor(opt.key, scope);
    const note = sourceNote(source);
    reply(
      `${opt.key} = ${formatSettingValue(opt, settings.effectiveFor(opt.key, scope))}${note ? ` ${note}` : ''}`,
    );
    if (note) reply(`  everywhere else: ${formatSettingValue(opt, settings.effective(opt.key))}`);
    if (settings.isModified(opt.key)) {
      // baseline, not opt.default: a themed key resets to the theme's value.
      reply(`  default: ${formatSettingValue(opt, settings.baseline(opt.key))}`);
    }
  }

  function aliasContext(networkId: number | null, target: string): AliasContext {
    if (networkId == null) return { channel: '', nick: '', network: '' };
    return {
      // A `:server:` buffer is not a send target; a `=nick` DCC chat is.
      channel: target.startsWith(':') ? '' : target,
      nick: networks.states[networkId]?.nick || '',
      network: networks.networks.find((n) => n.id === networkId)?.name ?? '',
    };
  }

  function cmdCommands(networkId: number | null, target: string): boolean {
    for (const commandLine of helpLines()) localInfo(networkId, target, commandLine);
    // Clears the input bar's "try /commands" hint (#1494). Best-effort, and not
    // held for settings to load: a double write is harmless.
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
    // Applies to this network; the server widens it to every network for -all or
    // away.all_networks (#994). No network (system buffer) means every network.
    // An empty message clears away.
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
    const here = networkId ? buffers.findByTarget(networkId, target) : null;
    // History never keeps the key, even for an alias or a key about to be refused.
    // After a `/wait` there is no history entry left to guard: the alias run did.
    if (verb === 'setkey' && !afterWait) {
      host.setHistoryKeeps(withoutFishKey(`/setkey ${argLine}`));
    }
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
    // A /me can carry the reply (#993). An empty one leaves it pending: the
    // server refuses it without sending anything.
    const taken = argLine.trim() ? replyTaken() : null;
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
    // The cell echoes it and routes the reply back to this buffer (#263).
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
    // Defaults to the DM's peer (#263). Never a channel, which would ping everyone
    // in it, nor a `=nick` DCC chat buffer name, which is not a nick.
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
      // A line to someone new: its buffer comes with the echo.
      buffers.activateWhenHere(networkId, channel ?? who);
    } else if (channel) {
      buffers.activateWhenHere(networkId, channel);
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
    // A raw PRIVMSG, not a `send`: the body (often `identify <password>`) is
    // never echoed into a buffer and no service DM buffer opens.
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
      // A channel key is one whitespace-free token, so only the next arg.
      const key = rest[1] || undefined;
      // False only when a JOIN had to be sent and the socket was closed.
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
    // /part keeps the buffer; /close drops it. A first word that is not a
    // channel is the reason, as in `/part heading out`.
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
    // Hides the buffer up to now behind a divider; off|undo drops the marker.
    const arg = argLine.trim().toLowerCase();
    if (arg === 'off' || arg === 'undo') {
      return sendOrToast({ type: 'unclear-buffer', networkId, target }, line);
    }
    return sendOrToast({ type: 'clear-buffer', networkId, target }, line);
  }

  function cmdMerge(networkId: number, target: string, argLine: string): boolean {
    // Opens the form, which is the confirm; nothing merges from here (#1007).
    const buf = networkId ? buffers.findByTarget(networkId, target) : null;
    useMergeBuffersStore().openPrompt({
      networkId,
      intoId: buf && isMergeable(buf) ? buf.id : null,
      fromName: argLine.trim(),
    });
    return true;
  }

  function cmdExport(networkId: number, target: string, argLine: string): boolean {
    const scope = parseExportScope(argLine);
    if (!scope) {
      localInfo(networkId, target, 'usage: /export [network|all]');
      return true;
    }
    void exportLogs(scope, networkId, target);
    return true;
  }

  function cmdRetention(line: string, networkId: number, target: string, argLine: string): boolean {
    // Server and system pseudo-buffers hold no prunable history, and the server
    // verb refuses them silently.
    if (!networkId || target.startsWith(':server:') || target === SYSTEM_KEY) {
      localInfo(networkId, target, 'retention: not available in this buffer');
      return true;
    }
    // The registry's bounds, the same ones the server validates with.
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
  // network.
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

  // The name a channel or a person is shown under (#1698): the same record
  // `/nickmeta <nick> name` writes.
  function cmdName(networkId: number | null, target: string, argLine: string): boolean {
    const reply = (msg: string) => localInfo(networkId, target, msg);
    if (networkId == null || target.startsWith(':')) {
      reply('/name: only a channel or a private message can be named.');
      return true;
    }
    if (!isChannelTarget(target) && networks.isOwnNick(networkId, target)) {
      reply('/name is for other people; yours is /displayname.');
      return true;
    }
    const parsed = parseNameCommand(argLine);
    if ('error' in parsed) {
      reply(parsed.error);
      return true;
    }
    // The store changes on the server's echo; only a frame that went out is
    // reported.
    const sent =
      parsed.op === 'reset'
        ? nickMetadata.reset(networkId, target, 'display-name')
        : nickMetadata.set(networkId, target, 'display-name', parsed.value);
    if (!sent) {
      reply('/name: not connected to the server, nothing changed.');
      return false;
    }
    if (parsed.op === 'reset') {
      reply(`${target} is shown under its real name.`);
      return true;
    }
    // A person's name is a display name, which a setting can turn off.
    const off = !isChannelTarget(target) && settings.effective('look.nick.display_names') === false;
    reply(
      off
        ? `${target} is named ${parsed.value}, shown once look.nick.display_names is on.`
        : `${target} is now shown as ${parsed.value}. /name alone goes back.`,
    );
    return true;
  }

  // IRCv3 metadata (#607) on own keys. A change is saved per network (#1189):
  // by the server as it goes out, or by REST when the network isn't connected,
  // to be set at the next connect.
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
    // Only a write needs room for own keys.
    const refusal = parsed.write ? ownMetadataRefusal(netState) : null;
    if (refusal) {
      localInfo(networkId, target, `/${verb}: ${refusal}.`);
      return true;
    }
    return sendRaw(networkId, target, parsed.line, line);
  }

  function cmdFlushq(line: string, networkId: number, target: string): boolean {
    // HexChat's name for it (#1322). The server marks each dropped message not
    // sent in its own buffer; this line is the count, or that nothing was waiting.
    // The count is left out when every dropped message is marked in this
    // buffer: it would say the same thing under them.
    //
    // First the lines this tab holds for a socket that is down, which the
    // server never saw. They are marked the way the server marks its own.
    // Read before the flush, which empties it.
    const queued = networks.states[networkId]?.sendPending ?? [];
    const unsent = flushOutbox(networkId);
    const here = buffers.findByTarget(networkId, target);
    const marked = [...queued, ...unsent];
    const markedHere = marked.filter((m) => {
      const own = buffers.findByTarget(networkId, m.target);
      return !own || own === here;
    });
    for (const held of unsent) {
      // A line to a nick with no buffer yet is marked here, or it is marked nowhere.
      const own = !!buffers.findByTarget(networkId, held.target);
      const said = own ? held.text : `${held.target}: ${held.text}`;
      buffers.pushMessage({
        networkId,
        target: own ? held.target : target,
        type: 'error',
        // One that was on a socket lost before its ack may be with the server,
        // which a /flushq made with the socket down cannot reach.
        text: held.mayHaveGone
          ? `not sent again, it may already have gone (send queue cleared): ${said}`
          : `not sent (send queue cleared): ${said}`,
        time: new Date().toISOString(),
      });
    }
    const report = (dropped: number) => {
      // More dropped than this buffer shows: one is marked somewhere else.
      const allHere = markedHere.length === marked.length && dropped <= markedHere.length;
      if (dropped > 0 && here && allHere) return;
      localInfo(
        networkId,
        target,
        dropped === 0
          ? 'nothing of yours is waiting to be sent'
          : `dropped ${dropped} waiting ${dropped === 1 ? 'message' : 'messages'}`,
      );
    };
    const pending = socketSendWithAck({ type: 'flush-send-queue', networkId });
    if (!pending) {
      // The socket is down, so the server's queue cannot be asked.
      if (unsent.length) report(unsent.length);
      else toastSendFailure('disconnected', line);
      return unsent.length > 0;
    }
    void pending.then((result) => {
      if (!result.ok) {
        if (unsent.length) report(unsent.length);
        toastSendFailure(result.error ?? 'unknown', line);
        return;
      }
      const dropped =
        ((result.data as { dropped?: number } | undefined)?.dropped ?? 0) + unsent.length;
      report(dropped);
    });
    return true;
  }

  function cmdWhois(networkId: number, target: string, rest: string[]): boolean {
    const who = rest[0];
    if (!who) {
      localInfo(networkId, target, 'usage: /whois <nick>');
      return true;
    }
    // openViewer sends the WHOIS itself (#92).
    useWhoisStore().openViewer(networkId, who);
    return true;
  }

  function cmdKick(line: string, networkId: number, target: string, rest: string[]): boolean {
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
    // IRCv3 draft/channel-rename (#858). A RENAME moves the buffer for everyone
    // in it; a refusal is said in the channel.
    const parsed = parseRename(rest, target, (name) => !!buffers.findByTarget(networkId, name));
    if ('error' in parsed) {
      localInfo(networkId, target, parsed.error);
      return true;
    }
    return sendRaw(networkId, target, parsed.line, line);
  }

  function cmdInvite(line: string, networkId: number, target: string, rest: string[]): boolean {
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
    // Wire order is INVITE <nick> <channel>. irc-framework's .invite() flips the
    // args, so the raw line is built here.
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
    // A bare /topic asks for the topic; the server says it in the channel (#1270).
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
    // mIRC's /channel opens its Channel Central the same way (#1270).
    const usage = `usage: /${verb} [#chan]`;
    // Completing a channel name leaves a trailing space, hence an empty last word.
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
    if (!rest.length) {
      localInfo(networkId, target, 'usage: /mode [target] <flags> [args]');
      return true;
    }
    // `+local` is both a flag string and a channel name: a channel wins only when one by that
    // name is open (#724).
    const looksLikeFlagsOnly = /^[+-]/.test(rest[0]) && !isChannelArgAmbiguous(rest[0], networkId);
    if (looksLikeFlagsOnly && isChannelTarget(target)) {
      return sendRaw(networkId, target, `MODE ${target} ${rest.join(' ')}`, line);
    }
    return sendRaw(networkId, target, `MODE ${argLine}`, line);
  }

  function cmdDisconnect(
    networkId: number,
    target: string,
    argLine: string,
    verb: 'disconnect' | 'quit',
  ): boolean {
    // A raw QUIT leaves irc-framework's requested_disconnect unset, so the
    // close looks unexpected and auto-reconnects. With no reason the server
    // uses its default quit message.
    const reason = argLine || undefined;
    networks.disconnect(networkId, reason).catch((err) => {
      localInfo(networkId, target, `/${verb} failed: ${err.message || 'could not disconnect'}`);
    });
    return true;
  }

  function cmdReconnect(networkId: number, target: string): boolean {
    networks.reconnect(networkId).catch((err) => {
      localInfo(networkId, target, `/reconnect failed: ${err.message || 'could not reconnect'}`);
    });
    return true;
  }

  function cmdList(networkId: number, argLine: string): boolean {
    // Opens the channel-list browser instead of sending a raw LIST (#335).
    const q = argLine.trim();
    if (q) chanlist.setQuery(networkId, q);
    channelListModal.open(networkId);
    return true;
  }

  function cmdJitsi(line: string, networkId: number, target: string): boolean {
    if (onServer(target)) {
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
    // Ban first so they can't rejoin before the kick.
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
    // False only when the socket is closed: skip the KICK.
    if (!sendRaw(networkId, target, `MODE ${channel} +b ${nick}`, line)) {
      return false;
    }
    return sendRaw(networkId, target, `KICK ${channel} ${nick}${trailer}`, line);
  }

  function cmdCycle(line: string, networkId: number, target: string, argLine: string): boolean {
    // Structured part/join, not a raw JOIN, which bypasses
    // ircManager.joinChannel and leaves joined=false in the DB, breaking
    // reconnect auto-join.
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
    // The server's send_notice verb publishes a self-copy to every tab; IRC
    // servers don't echo a NOTICE. ackedSend so a failure toasts: there is no
    // optimistic bubble.
    const who = rest[0];
    // Slice past the target to keep the body's internal spacing.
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
    if (onServer(target)) {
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
    // What an alias (#276) uses to speak in its buffer. A leading slash stays text.
    if (onServer(target)) {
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
    // /format reads markdown and `$` tokens, /plain reads neither, whatever
    // input.auto_format says (#1610).
    if (onServer(target)) {
      localInfo(networkId, target, `usage: /${verb} <text> — run inside a channel or DM`);
      return true;
    }
    if (!argLine.trim()) return true;
    const taken = replyTaken();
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
    // A plain message, not an ACTION, as in Slack, Discord and mIRC scripts.
    if (onServer(target)) {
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

  // `/wait <seconds>` is read by runAliasLines; what reaches here is `/wait stop`
  // or a `/wait` typed on its own, which has nothing to pause.
  function cmdWait(networkId: number | null, target: string, rest: string[]): boolean {
    if (rest[0]?.toLowerCase() === 'stop' && rest.length === 1) {
      const run = stopAliasWait();
      if (!run) {
        localInfo(networkId, target, 'no alias is waiting.');
        return true;
      }
      // Here, and in the buffer it was for if that is another.
      reportStopped(run);
      const home = homeOf(run);
      if (home.networkId !== networkId || home.target !== target) {
        localInfo(networkId, target, `/${run.name} stopped: ${notRun(run.left)}.`);
      }
      return true;
    }
    localInfo(
      networkId,
      target,
      'usage: /wait <seconds> between the commands of an alias, e.g. /alias hi /say hello; /wait 2; /say anyone around?   ·   /wait stop drops the rest of one that is waiting',
    );
    return true;
  }

  // `expanded`: the line came out of an alias (#276) and runs as it stands. An
  // alias's own name in its body is the command it replaced.
  function handleCommand(
    line: string,
    networkId: number | null,
    target: string,
    expanded = false,
  ): boolean {
    const [cmd, ...rest] = line.slice(1).split(/\s+/);
    const argLine = line.slice(1 + cmd.length).trim();
    // An alias wins over a command of its name.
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
      // A failed send means the socket is closed, and for the earlier commands
      // too, as this loop never yields: the run ends and the typed line stays
      // in the composer.
      const before = pendingCommandAcks.length;
      // One run waits at a time (#1731): a new one takes the place of the last.
      // Not from inside a resumed run, whose own timer is already spent.
      if (!afterWait) reportStopped(stopAliasWait());
      typedAliasLine = line;
      try {
        // History is written when this returns, before a `/setkey` after a
        // `/wait` gets to keep its key out (cmdFish), and whether or not the
        // wait lets it run: kept out now.
        const verbs = lines.map((l) => resolveVerb(l.slice(1).split(/\s+/)[0] ?? ''));
        const firstWait = verbs.findIndex((v) => v === 'wait' || v === 'sleep');
        const lateKey = firstWait === -1 ? -1 : verbs.indexOf('setkey', firstWait);
        if (lateKey !== -1) host.setHistoryKeeps(withoutFishKey(lines[lateKey]!));
        if (runAliasLines(name, line, lines, 0, networkId, target) !== -1) return false;
      } finally {
        typedAliasLine = null;
      }
      // Commands with no ACK (a raw line, a join) can't be seen failing, so the
      // tracked ones don't speak for the whole line.
      const tracked = pendingCommandAcks.slice(before);
      if (tracked.length < lines.length) for (const ack of tracked) ack.origin.partial = true;
      return true;
    }
    // Every verb in the command table (lib/commands/registry.ts) needs a case
    // below and the reverse, or this file stops type-checking. Null is a word
    // the table doesn't know.
    const verb = resolveVerb(cmd);

    // Network-agnostic commands run with no active network, including from the
    // system buffer. The gate below then narrows networkId to a number.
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
      case 'wait':
      case 'sleep':
        return cmdWait(networkId, target, rest);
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
        return runCategory(argLine, networkId, target);
      case 'name':
        return cmdName(networkId, target, argLine);
      case 'number':
        return runNumber(argLine, networkId, target);
      case 'go':
        return runGo(argLine, networkId, target);
      case 'emoji':
        // The picker opens on the search, if one was given (#1751). It lives in
        // the status bar, which the system buffer has none of.
        if (!networks.activeBuffer) {
          localInfo(networkId, target, '/emoji: open a channel or a conversation first.');
          return true;
        }
        setEmojiPanelOpen(true, argLine.trim());
        return true;
      case 'network':
      case 'net':
        // Async: reports into the buffer when it settles and catches its own errors.
        void runNetwork(argLine, networkId, target);
        return true;
      case 'set':
        runSet(argLine, networkId, target);
        return true;
      case 'unset':
        runUnset(argLine, networkId, target);
        return true;
      case 'get':
        runGet(argLine, networkId, target);
        return true;
      case 'dcc':
        void runDcc(argLine, networkId, target);
        return true;
      case 'xdcc':
        void runXdcc(argLine, networkId, target);
        return true;
      case 'theme':
        void runTheme(argLine, networkId, target);
        return true;
      case 'avatars':
        void runAvatars(argLine, networkId, target);
        return true;
      case 'sheep':
        // Undocumented.
        runSheep(argLine, networkId, target);
        return true;
    }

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
        // Channels also PART; DMs are only hidden.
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
        // Caller ID (#206). The wire takes one comma list, and no argument asks
        // for the list, as in irssi.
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
        // Keeps the password just given to NickServ as the network's login (#1412).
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
      // The network's own HELP (704/705/706); the local cheatsheet is /commands (#316).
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
