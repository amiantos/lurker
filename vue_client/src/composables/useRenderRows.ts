// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { ComputedRef, Ref } from 'vue';
import { computed } from 'vue';
import type { AwayState } from '../stores/networks.js';
import { ignoresClear, useBuffersStore } from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useReplyQuote } from './useReplyQuote.js';
import { useRedactionsStore } from '../stores/redactions.js';
import type { Redaction } from '../../../shared/redaction.js';
import { useHighlightRulesStore } from '../stores/highlightRules.js';
import { useRelayBotsStore } from '../stores/relayBots.js';
import { formatDate, formatDayLabel } from '../utils/timestamp.js';
import { consolidateRows } from '../utils/consolidate.js';
import type { ConsolidationGroup } from '../../../shared/consolidate.js';
import { collapseDisplay, headedType } from '../utils/collapseDisplay.js';
import { asEventMode, eventModeKey, isNoiseType } from '../../../shared/eventFilter.js';
import { smartHidesMode, type ModeChange } from '../../../shared/modes.js';
import type { MemberLike } from './useMemberActions.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { sameName } from '../utils/foldName.js';
import type { ReplyContext, ReplyParent } from '../../../shared/replies.js';
import type { BufferMessage } from '../stores/buffers.js';

// Extended BufferMessage fields accessed in the template and script
// (beyond the core BufferMessage definition which uses [key: string]: unknown).
export interface ChatMessage {
  id?: number | null;
  networkId: number;
  target: string;
  type: string;
  nick?: string;
  text?: string;
  time?: string;
  self?: boolean;
  // Our own message, held in the send queue and not yet sent (#1326).
  pending?: boolean;
  alt?: boolean;
  matched?: unknown;
  newNick?: string;
  kicked?: string;
  invited?: string;
  userhost?: string;
  // chghost (#591): the mask AFTER the change. `userhost` holds the old one,
  // so a line can show both.
  newIdent?: string;
  newHost?: string;
  // extended-join (#508): the joining user's services account, when the
  // network supports the cap and they're identified.
  account?: string | null;
  // System-buffer lines (#355): the network this line is about, when any. The
  // prefix column resolves the network's current name from it.
  originNetworkId?: number | null;
  // A line RPE2E decrypted, before it was removed in 2.9.0. Still on old rows:
  // its msgid is the ciphertext's, so it takes no reply or reaction.
  e2e?: boolean;
  // Severity for `type: 'e2e'` status lines (FiSH now): drives the tag color.
  level?: 'info' | 'warn';
  // Relay-bot re-attribution (#277). When set, this row was authored by a nick
  // the user marked as a relay bot: `nick`/`text` have been swapped to the
  // embedded speaker, `relayBot` holds the bot's real nick (the actual IRC
  // entity), and `relaySource` is the source label when the line has one. A
  // row is relayed when `relayBot` is set, source or no source.
  // These exist only on the per-render display clone, never on the stored row.
  relayBot?: string;
  relaySource?: string | null;
  // Sent to a rank of the channel alone (`@#chan`, STATUSMSG): the rank's
  // symbol. The line's target is the channel itself (#1408).
  statusmsg?: string;
  // Sent to the user alone and shown in a channel (+channel-context, #1614).
  private?: boolean;
  // FiSH (#1607): read with the buffer's key; in the clear where there is a
  // key; encrypted and unreadable (cut short).
  fish?: boolean;
  fishPlain?: boolean;
  fishFailed?: boolean;
  // MODE rows: the message's change list, each entry carrying the class the
  // server stamped on it (`prefix` / `list` / `chan`). The browser never sees
  // ISUPPORT, so `kind` is the only way to tell op churn from a ban — see
  // shared/modes.ts and docs/CLIENT_PROTOCOL.md §7.4.
  modes?: ModeChange[];
  // IRCv3 reply (#993): the line this one answers, as the server resolved it by
  // msgid within the buffer — see shared/replies.ts.
  replyTo?: ReplyContext;
  // The line was deleted (#1013): the server blanked its text and this says
  // who and when. On rows read back; a live deletion rides the redactions
  // store, which renderRows asks.
  redaction?: Redaction;
  // A deleted line's words, while the reader has it open (#1593): on the
  // display clone only. Never in `text`, which previews, attachments and the
  // copied log read.
  revealedText?: string;
  // A reply's text before its address came off for display: on the display
  // clone only, for the copied log (#608, lib/copyLog).
  addressedText?: string;
  msgid?: string;
  [key: string]: unknown;
}

// A row emitted by renderRows — either a real message row, a consolidation
// summary, or a divider marker.
export interface RenderRow {
  // Message row
  m?: ChatMessage;
  // A reply's answered line as its reply line shows it (#993): null for
  // "unavailable". Decided once per row in renderRows — it runs the ignore
  // matcher — rather than per template binding. Absent on a non-reply.
  replyParent?: ReplyParent | null;
  // A reply whose quote the row before already shows: the same author answering
  // the same line, as obby and goguma tag every chunk of a split reply.
  replyContinued?: boolean;
  alt?: boolean;
  key: string | number;
  // Divider row
  divider?: string;
  // An unread divider: the boundary it marks, and whether it is the one held
  // from before an absence (buffers.pauseReading).
  after?: number;
  held?: boolean;
  dateStr?: string;
  awayMessage?: string;
  awayAt?: string;
  backAt?: string;
  clearedAt?: string;
  // Consolidation row (from consolidateRows)
  consolidation?: boolean;
  groups?: ConsolidationGroup[];
  time?: string;
  firstId?: number | string | null;
  lastId?: number | string | null;
  // The rows the summary folded, and whether they are drawn under it (#1430).
  rows?: readonly RenderRow[];
  expanded?: boolean;
  // Display-collapsing tags (mutated by collapseDisplay)
  continuationAuthor?: boolean;
  continuationTime?: boolean;
  // A NOHIGHLIGHT ignore rule matched — suppress the highlight tint (#301).
  nohilight?: boolean;
  // The row whose action menu is open.
  selected?: boolean;
  // A highlight rule matched — server stamp (m.matched) OR live client eval
  // (#349), so a freshly added rule tints scrollback without a reload.
  highlight?: boolean;
}

// How long away/back markers stay once the user is back.
const PRESENCE_MARKER_TTL_MS = 30 * 60 * 1000;

/** What row building needs of the list it draws for. */
export interface RenderRowsHost {
  buffer: ComputedRef<ReturnType<ReturnType<typeof useBuffersStore>['byKey']> | null>;
  messages: ComputedRef<readonly BufferMessage[] | (BufferMessage | ChatMessage)[]>;
  selfLower: ComputedRef<string | null>;
  selectedMessageId: Ref<number | null>;
  awayState: ComputedRef<AwayState | null>;
  now: Ref<number>;
  isMobile: Ref<boolean>;
  replyQuote: ReturnType<typeof useReplyQuote>;
  nickIsSelf(member: MemberLike | string): boolean;
  isRunExpanded(run: readonly { key: string | number }[]): boolean;
  headAuthor(m: ChatMessage | undefined): string;
  time(iso: string | undefined): string;
}

/** The rows a buffer's message list draws: the display settings that shape
 *  them, and `renderRows`, which folds the stored messages into rows. */
export function useRenderRows(host: RenderRowsHost) {
  const settings = useSettingsStore();
  const ignores = useIgnoresStore();
  const redactions = useRedactionsStore();
  const highlights = useHighlightRulesStore();
  const relayBots = useRelayBotsStore();
  const {
    buffer,
    messages,
    selfLower,
    selectedMessageId,
    awayState,
    now,
    isMobile,
    replyQuote,
    nickIsSelf,
    isRunExpanded,
    headAuthor,
    time,
  } = host;

  // The event-noise tier (#666). One enum answers "which presence events survive"
  // for this device class; everything below it only tunes the survivors.
  const eventMode = computed(() => asEventMode(settings.effective(eventModeKey(isMobile.value))));
  const smartFilterEnabled = computed(() => eventMode.value === 'smart');
  const smartFilterDelayMs = computed(
    () => ((settings.effective('chat.smart_filter_delay') as number) || 0) * 60_000,
  );
  const smartFilterUnmaskMs = computed(
    () => ((settings.effective('chat.smart_filter_join_unmask') as number) || 0) * 60_000,
  );
  const smartFilterJoin = computed(() => !!settings.effective('chat.smart_filter_join'));
  const smartFilterQuit = computed(() => !!settings.effective('chat.smart_filter_quit'));
  const smartFilterNick = computed(() => !!settings.effective('chat.smart_filter_nick'));
  const smartFilterMode = computed(() => !!settings.effective('chat.smart_filter_mode'));

  // At the `none` tier there are no event rows left to fold, so the consolidation
  // pass is skipped outright rather than run over a stream it can't match.
  const consolidateEnabled = computed(
    () => eventMode.value !== 'none' && !!settings.effective('chat.consolidate_joins'),
  );
  const consolidateMaxNames = computed(
    () => (settings.effective('chat.consolidate_max_names') as number) || 5,
  );

  const showEventHost = computed(() => !!settings.effective('chat.show_event_host'));
  const showJoinAccount = computed(() => !!settings.effective('chat.show_join_account'));
  // Mode changes as sentences, or as their letters alone (#1656).
  const modeWords = computed(() => settings.effective('chat.mode_words') !== false);

  const collapseAuthorsEnabled = computed(
    () => !!settings.effective('look.message.collapse_authors'),
  );
  const collapseAuthorsWindowMs = computed(
    () =>
      Math.max(0, (settings.effective('look.message.collapse_authors_window') as number) || 0) *
      60_000,
  );
  const collapseTimestampsEnabled = computed(
    () => !!settings.effective('look.message.collapse_timestamps'),
  );

  // look.message.layout: traditional / modern. Modern is `compact` in this
  // file's own names (its classes, this computed), from before the layouts were
  // renamed; the settings moved, the code did not. Compact swaps the three-column rows
  // for a two-line stack (head: who + time, body below) on headed rows
  // (`headed`); actions and activity events stay single-line. A mobile-width
  // viewport is always compact: the grid does not fit a phone.
  const compactMode = computed(
    () => isMobile.value || settings.effective('look.message.layout') === 'modern',
  );

  // Compact mode forces author collapsing — the head is the only place the
  // nick appears, and without collapsing the buffer is wall-to-wall headers.
  // It ignores timestamp collapsing: a message's time lives on its head, so
  // every head shows one and continuation rows show none. Every headed type
  // collapses there (#1180), in runs of its own: a notice's head carries the
  // nick as a message's does, where the standard layout's `-nick-` prefix is
  // the line's, and the server's own text folds under the network's name.
  const effectiveCollapseAuthors = computed(
    () => compactMode.value || collapseAuthorsEnabled.value,
  );
  // Avatars (#607) live in the compact layout only: the standard grid has no
  // column for them. The setting is read here so the gutter class and the tile
  // agree.
  const showAvatars = computed(
    () => compactMode.value && settings.effective('look.message.avatars') === true,
  );
  const effectiveCollapseTimestamps = computed(
    () => !compactMode.value && collapseTimestampsEnabled.value,
  );

  // Striped row types — chat-shaped events that receive .line.alt zebra striping.
  // System events (join/part/quit/nick/mode/topic/etc.) are never striped, so
  // smart-filtering them out can't desync the pattern. Authoritative parity is
  // stored server-side on messages.alt per (network_id, target), computed at
  // insert time across only these types.
  const STRIPED_TYPES = new Set(['message', 'action', 'notice']);

  // Keep transformed rows stable across appends, so their segment cache and child
  // props can be reused. Weak keys follow the lifetime of the stored message.
  const displayByMessage = new WeakMap<ChatMessage, ChatMessage>();

  // The message rows of the draw before, by key: see the end of renderRows.
  let rowsBefore = new Map<string | number, RenderRow>();
  function sameFields(a: object, b: object): boolean {
    const keys = Object.keys(b);
    return (
      Object.keys(a).length === keys.length &&
      keys.every(
        (key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key],
      )
    );
  }
  // A reply's quoted line is made anew each pass when it is a relayed or a
  // deleted one (useReplyQuote), so it is the same by what it holds.
  function sameRow(a: RenderRow, b: RenderRow): boolean {
    const { replyParent: quoteA, ...restA } = a;
    const { replyParent: quoteB, ...restB } = b;
    if (!sameFields(restA, restB)) return false;
    return quoteA === quoteB || (!!quoteA && !!quoteB && sameFields(quoteA, quoteB));
  }

  // One-pass walk over messages to (a) decide which rows the smart filter
  // should hide and (b) tag rows with alt-row striping.
  const renderRows = computed((): RenderRow[] => {
    const list = messages.value;
    const buf = buffer.value;
    const out: RenderRow[] = [];

    const filterOn = smartFilterEnabled.value && !!buf?.speakers;
    const hideAllEvents = eventMode.value === 'none';
    const ownNickLc = selfLower.value;
    const delayMs = smartFilterDelayMs.value;
    const unmaskMs = smartFilterUnmaskMs.value;
    const fJoin = smartFilterJoin.value;
    const fQuit = smartFilterQuit.value;
    const fNick = smartFilterNick.value;
    const fMode = smartFilterMode.value;

    // "Did this nick speak in the window ending at `at`?" — the one comparison
    // both smart-filter branches make, differing only in whose name goes in: the
    // presence branch asks about an event's actor, the mode branch about each
    // nick it acted on. Hoisted out of the row loop below so an ordinary chat
    // line doesn't allocate a pair of closures it will never call.
    const lastSpokeOf = (nick: string): number | undefined =>
      buf?.speakers[nick.toLowerCase()]?.lastTime;
    const spokeRecently = (nick: string, at: number): boolean => {
      const lastSpoke = lastSpokeOf(nick);
      return lastSpoke != null && lastSpoke <= at && at - lastSpoke <= delayMs;
    };
    // Our own churn is never hidden. A rename is checked under BOTH nicks: nick rows carry no self
    // flag, and own-nick can land before the row renders, leaving the OLD name failing the test.
    const isOurs = (m: ChatMessage): boolean =>
      nickIsSelf(m.nick ?? '') || nickIsSelf(m.newNick ?? '');

    const dividerAfterId = buf?.dividerAfterId || 0;
    // Skip divider insertion entirely when there's nothing to mark (no pointer
    // yet, or pointer at 0 = brand-new buffer where every message is "first
    // time you're seeing this").
    let dividerInserted = dividerAfterId === 0;
    // The marker as it stood when nobody was left at this client
    // (buffers.pauseReading). It is drawn where it was until a row is shown
    // past the new boundary, and gives way to that one then.
    const heldAfterId = buf?.dividerHeldId || 0;
    let heldIdx = heldAfterId > 0 && heldAfterId < dividerAfterId ? -1 : null;

    // /clear marker. Filter is suppressed while the buffer is detached — a
    // search/highlight jump shows context around its anchor regardless of the
    // marker, so the user can peek without losing their fresh slate. clearedAt
    // gating means a buffer with no active clear emits no divider; we still
    // run the loop normally.
    const clearedBeforeId = !buf || ignoresClear(buf) ? 0 : buf.clearedBeforeId || 0;
    const clearedAt = !buf || ignoresClear(buf) ? null : buf.clearedAt || null;
    let clearedInserted = !clearedAt;
    const pushClearedDivider = () => {
      if (!clearedAt) return;
      out.push({ divider: 'cleared', clearedAt, key: 'cleared-divider' });
    };

    // Self-presence anchors. The away divider lands before the first message
    // newer than the user's last /away time; the back divider lands before the
    // first message newer than the matching /back. Anchoring by message time
    // (not id) means the markers stay correctly placed even if buffer history
    // was prepended later — message ids are insertion-order, but `time` reflects
    // when the message actually happened.
    const aw = awayState.value;
    const awaySinceMs = aw?.since ? Date.parse(aw.since) : null;
    const backAtMs = aw?.backAt ? Date.parse(aw.backAt) : null;
    const presenceExpired = backAtMs != null && now.value - backAtMs > PRESENCE_MARKER_TTL_MS;
    let awayInserted = !awaySinceMs || presenceExpired;
    let backInserted = !backAtMs || presenceExpired;

    // Day-change marker: WeeChat-style date line emitted before the first
    // visible message of each local calendar day (including the very first
    // message in the buffer). Tracked across the loop below.
    let lastDayKey = null;
    const pushAwayDivider = () => {
      if (!aw) return;
      out.push({
        divider: 'away',
        awayMessage: aw.message ?? undefined,
        awayAt: aw.since ?? undefined,
        key: 'presence-away',
      });
    };
    const pushBackDivider = () => {
      if (!aw) return;
      out.push({
        divider: 'back',
        awayAt: aw.since ?? undefined,
        backAt: aw.backAt ?? undefined,
        key: 'presence-back',
      });
    };

    const networkId = buf?.networkId;
    const bufTarget = buf?.target ?? '';
    const bufIsDm = !isChannelTarget(bufTarget) && !bufTarget.startsWith(':server:');

    for (let i = 0; i < list.length; i++) {
      // Cast to ChatMessage so template-used properties are typed; BufferMessage
      // uses [key: string]: unknown for extra fields (time, self, alt, userhost…).
      const m = list[i] as ChatMessage;
      const key = m.id ?? `live:${i}`;
      let hidden = false;

      // /clear filter (hard hide). Comes first so the divider, when emitted
      // below, lands above every other filter's surviving rows.
      if (clearedBeforeId > 0 && m.id != null && Number(m.id) <= clearedBeforeId) continue;

      // `none` tier (#666): drop every event row outright — including your own,
      // and including mode changes. Unconditional on purpose: a reader who asked
      // for no event noise on this device wants none of it, not
      // none-except-mine. Kicks, topic changes and invites sit outside
      // NOISE_TYPES and still render — see the warning there before treating that
      // as a principle. Placed with the other hard hides so the rows never
      // reach the ignore/highlight evaluation below, and so dividers anchor to
      // the first row the reader can actually see.
      if (hideAllEvents && isNoiseType(m.type)) continue;

      // A `usermode` row is state with no text, and drew as a blank line
      // (#1518). The server no longer stores them; the ones it already has
      // stay in history until retention ages them out.
      if (m.type === 'usermode') continue;

      // Render-time ignore filter (issue #301). Self-authored events are never
      // hidden. The matcher gets full event context so level/channel/pattern
      // rules apply. A NOHIGHLIGHT rule doesn't hide — it suppresses the row's
      // highlight tint (rowNohilight → rowClass), which also retro-applies to
      // backlog rows the server stamped before the rule existed. Removing a rule
      // re-runs this computed and hidden rows reappear without a backlog reload.
      let rowNohilight = false;
      if (!m.self && m.nick && networkId) {
        const verdict = ignores.evaluate(networkId, {
          nick: m.nick,
          userhost: m.userhost ?? null,
          target: bufTarget,
          // A deleted line is judged by what it said (#1593): one a pattern
          // rule hid while it stood must not come back as a placeholder that
          // opens onto the same words.
          text: m.text || redactions.get(m)?.text || '',
          type: m.type,
          isDm: bufIsDm,
        });
        if (verdict.hide) continue;
        rowNohilight = verdict.nohilight;
      }

      // Render-time highlight match (#349). The server stamps m.matched at insert
      // (drives notifications + the highlights feed). For the live tint we evaluate
      // against the *current* rules instead, so adding a rule lights matching rows
      // up AND removing/disabling one clears them — honoring -network/-channels/
      // -mask scope. Client evaluation is authoritative once the rule store has
      // loaded; until then we fall back to the server stamp.
      let rowHighlight = !!m.matched;
      // A reply to one of our lines is a highlight with no rule behind it (#993):
      // the live rule evaluation below can't see it, so it has to survive that.
      // The server's stamp, not replyTo.parent — the parent can be gone (retention)
      // or stored after the reply, and the stamp is what the badge and feed count.
      const replyToSelf = !m.self && !!m.replyToSelf;
      if (highlights.loaded && !m.self && networkId) {
        rowHighlight =
          highlights.evaluate(networkId, {
            nick: m.nick,
            userhost: m.userhost ?? null,
            target: bufTarget,
            text: m.text ?? '',
            type: m.type,
            self: m.self,
          }) || replyToSelf;
      }

      // Parsed once and reused by the smart filter and the presence dividers
      // below — this is a string parse on every surviving row, so it should
      // happen exactly once.
      const mTimeMs = Date.parse(m.time ?? '') || 0;

      if (filterOn && m.nick && !m.self) {
        if (m.type === 'mode') {
          // A MODE row is judged on the nicks it acted ON, never on the nick that
          // sent it. The author of a mode line is nearly always ChanServ or an op
          // bot, and those never speak in the channel — key on the author and the
          // rung degenerates into "hide every mode change". weechat judges the
          // target (irc-mode.c, where the speaking-time test sits inside the
          // per-nick mode branch); halloy judges the author, and that looks like
          // a bug rather than a choice.
          //
          // The decision itself is shared (and unit-tested) rather than written
          // out here, because iOS has to reach the same verdict row for row.
          if (
            fMode &&
            smartHidesMode(m.modes, m.nick, ownNickLc, (nick) => spokeRecently(nick, mTimeMs))
          ) {
            hidden = true;
          }
        } else {
          const filterable =
            (m.type === 'join' && fJoin) ||
            // chghost rides the quit toggle rather than adding a fourth setting:
            // it's the same churn from the same silent lurkers (identifying to
            // services after a netsplit fires one per shared channel), which is
            // exactly what smart filtering exists to absorb. weechat ships a
            // dedicated smart_filter_chghost for the same reason (#591).
            ((m.type === 'part' || m.type === 'quit' || m.type === 'chghost') && fQuit) ||
            (m.type === 'nick' && fNick);
          if (filterable && !isOurs(m)) {
            const lastSpoke = lastSpokeOf(m.nick);
            const unmasked =
              m.type === 'join' &&
              unmaskMs > 0 &&
              lastSpoke != null &&
              lastSpoke > mTimeMs &&
              lastSpoke - mTimeMs <= unmaskMs;
            // Joins only: a mode is never revived by what its target says next.
            // weechat scopes smart_filter_join_unmask the same way.
            // ⚠ Judged by the OLD nick only. renameMember copies a speaker's entry to the new nick
            // rather than moving it, so the actor's own lines are still under the name the row
            // prints; asking the new nick too would credit them with whatever an earlier holder of
            // that nick said.
            if (!spokeRecently(m.nick, mTimeMs) && !unmasked) hidden = true;
          }
        }
      }

      if (hidden) continue;

      // Cleared divider sits at the very top of the visible region — above the
      // day-change marker so the user sees "cleared at …" before any date.
      if (!clearedInserted) {
        pushClearedDivider();
        clearedInserted = true;
      }

      // Day-change marker before the first visible row of each local day.
      const dayKey = formatDate(m.time ?? '');
      if (dayKey && dayKey !== lastDayKey) {
        out.push({ divider: 'date', dateStr: formatDayLabel(m.time ?? ''), key: `date:${dayKey}` });
        lastDayKey = dayKey;
      }

      if (!awayInserted && awaySinceMs != null && mTimeMs > awaySinceMs) {
        pushAwayDivider();
        awayInserted = true;
      }
      if (!backInserted && backAtMs != null && mTimeMs > backAtMs) {
        pushBackDivider();
        backInserted = true;
      }
      // Insert the unread divider before the first visible row with id past
      // the snapshot. Tolerates the exact-id row being filtered out: we just
      // pick the next surviving row past the boundary.
      if (!dividerInserted && m.id != null && Number(m.id) > dividerAfterId) {
        // Either way the held one is done: rows are in time order, and a
        // replayed line can put this boundary ahead of that one.
        if (heldIdx != null && heldIdx >= 0) out.splice(heldIdx, 1);
        heldIdx = null;
        out.push({ divider: 'unread', key: 'unread-divider', after: dividerAfterId });
        dividerInserted = true;
      } else if (heldIdx === -1 && m.id != null && Number(m.id) > heldAfterId) {
        heldIdx = out.length;
        out.push({ divider: 'unread', key: 'unread-divider', after: heldAfterId, held: true });
      }
      // Relay-bot re-attribution (#277). If this line's author is a nick the user
      // marked as a relay/bridge bot, parse its `[source] <nick> message` envelope
      // and display the embedded speaker as the author instead. Display-only: we
      // push a shallow clone so the stored row keeps the bot's nick/text (unmark
      // restores the raw view instantly). Coloring, author-continuation collapse,
      // and the body all key off the clone, so a relayed user gets their own
      // colour and consecutive lines from the same person collapse naturally.
      // Highlights/ignores ran above on the raw line — the bot's full text is a
      // superset of the embedded text, so a ping inside it still fires. Speech
      // and /me only (#1684), never a notice; a /me the bot spelled out in a
      // message (`[source] * nick waves`) is drawn as the action it relays.
      // A deleted line (#1013), read back that way or deleted while on screen.
      // Network lines only: the system buffer's rows have an id space of their
      // own.
      const redaction = networkId != null ? redactions.get(m) : undefined;
      let mDisplay = m;
      // What a deleted line said, as it would have been drawn (#1593).
      let deletedWords = redaction?.text;
      {
        // Chained bridges (#801) included — see relayBots.unwrap. A deleted
        // line read back has no text left on the row; its kept words say who a
        // relay was speaking for, as they did when it was live.
        const parsed = relayBots.unwrap(networkId, redaction ? { ...m, redaction } : m);
        if (parsed) {
          mDisplay = {
            ...m,
            ...(parsed.action ? { type: 'action' } : {}),
            nick: parsed.nick,
            text: parsed.text,
            relayBot: parsed.bot ?? m.nick,
            relaySource: parsed.source,
          };
          if (deletedWords != null) deletedWords = parsed.text;
        }
      }
      // A reply: its quote, and its text without the address the quote makes
      // redundant (useReplyQuote).
      // It shows its placeholder in place of its words, and the words under it
      // while the reader has it open.
      if (redaction) {
        mDisplay = { ...mDisplay, text: '', redaction };
        if (deletedWords != null && redactions.isRevealed(m.id)) {
          mDisplay.revealedText = deletedWords;
        }
      }
      let replyParent: ReplyParent | null = null;
      let replyContinued = false;
      if (m.replyTo) {
        const shown = replyQuote.shownReply(m.replyTo, mDisplay, networkId, bufTarget);
        replyParent = shown.parent;
        if (shown.text !== (mDisplay.text ?? '')) {
          // The text as said rides along for the copied log (#608), which has
          // no quote to carry the address.
          mDisplay = { ...mDisplay, text: shown.text, addressedText: mDisplay.text ?? '' };
        }
        // One quote for a split reply: obby and goguma tag every chunk of a long
        // one, where Lurker and halloy tag the first. Only while it reads as one
        // run of the same speaker's (collapseDisplay's author window; a relayed
        // speaker is theirs by bridge too): a divider, anyone else's line, or a
        // later reply to the same line, and the quote shows again.
        const prev = out[out.length - 1]?.m;
        // Non-negative, as collapseDisplay has it: a bouncer replay can stamp a
        // row older than the one above it, and that's a new reply, not more of it.
        const deltaMs = mTimeMs - (Date.parse(prev?.time ?? '') || 0);
        replyContinued =
          !!prev?.replyTo &&
          prev.replyTo.msgid === m.replyTo.msgid &&
          prev.type === m.type &&
          !!prev.self === !!m.self &&
          prev.relaySource === mDisplay.relaySource &&
          (prev.relayBot ?? '') === (mDisplay.relayBot ?? '') &&
          // A relayed author's name is the far platform's, not this network's.
          ((prev.nick ?? '').toLowerCase() === (mDisplay.nick ?? '').toLowerCase() ||
            (!mDisplay.relaySource &&
              sameName(buffer.value?.networkId, prev.nick, mDisplay.nick))) &&
          deltaMs >= 0 &&
          deltaMs <= collapseAuthorsWindowMs.value;
      }
      if (mDisplay !== m) {
        const previous = displayByMessage.get(m);
        // Compare every copied field, not just the transformed body: edits to
        // metadata (time, reply context, reactions, etc.) must also reach the row.
        const keys = Object.keys(mDisplay) as (keyof ChatMessage)[];
        if (
          previous &&
          Object.keys(previous).length === keys.length &&
          keys.every((key) => Object.hasOwn(previous, key) && previous[key] === mDisplay[key])
        ) {
          mDisplay = previous;
        } else {
          displayByMessage.set(m, mDisplay);
        }
      } else {
        displayByMessage.delete(m);
      }
      out.push({
        m: mDisplay,
        alt: STRIPED_TYPES.has(m.type) && !!m.alt,
        key,
        nohilight: rowNohilight,
        highlight: rowHighlight,
        ...(m.replyTo ? { replyParent } : {}),
        ...(replyContinued ? { replyContinued } : {}),
      });
    }

    // Both presence timestamps newer than every loaded message → markers land
    // at the very end of the buffer (e.g. you went away after the most recent
    // message and nothing has arrived yet).
    if (!awayInserted) pushAwayDivider();
    if (!backInserted) pushBackDivider();
    // Every loaded row got filtered by /clear (or the buffer is empty) — drop
    // the divider at the end so the user still sees an undo affordance.
    if (!clearedInserted) pushClearedDivider();

    // Final pass: merge consecutive join/part/quit/nick/chghost rows into a single
    // summary row when consolidation is enabled. Dividers break runs (we want
    // the away/back/unread markers to land between events, not get swallowed
    // by a multi-event group). Recent speakers come from the same `speakers`
    // map nick completion uses, so the cap prefers nicks the reader knows.
    let final: RenderRow[] = out;
    if (consolidateEnabled.value) {
      const speakers = buf?.speakers ? Object.keys(buf.speakers) : [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      final = consolidateRows(out as any, {
        enabled: true,
        maxNames: consolidateMaxNames.value,
        recentSpeakers: speakers,
        isExpanded: isRunExpanded,
      }) as RenderRow[];
    }
    // Per-row display collapsing (nick + timestamp dedupe). Runs over the same
    // row shape consolidateRows emits and tags rows in place — the template
    // checks row.continuationAuthor / row.continuationTime to render empty
    // prefix/time cells (the columns stay aligned).
    if (effectiveCollapseAuthors.value || effectiveCollapseTimestamps.value) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      collapseDisplay(final as any, {
        collapseAuthors: effectiveCollapseAuthors.value,
        // Compact: every headed type folds into runs (#1180); the standard
        // layout folds plain messages only.
        collapseTypes: compactMode.value ? headedType : undefined,
        authorOf: (m) => headAuthor(m as ChatMessage | undefined),
        authorWindowMs: collapseAuthorsWindowMs.value,
        collapseTimestamps: effectiveCollapseTimestamps.value,
        formatTime: (iso) => time(iso),
      });
    }
    // A row that came out as it did the draw before is that draw's own object,
    // so its MessageRow has nothing new to draw (#1639).
    const kept = new Map<string | number, RenderRow>();
    // Read here and carried on its row: read by each row, opening a menu would
    // draw every one of them.
    const selectedId = selectedMessageId.value;
    for (let i = 0; i < final.length; i++) {
      const row = final[i];
      if (!row.m) continue;
      if (selectedId != null && row.m.id === selectedId) row.selected = true;
      const before = rowsBefore.get(row.key);
      if (before && sameRow(before, row)) final[i] = before;
      kept.set(row.key, final[i]);
    }
    rowsBefore = kept;
    return final;
  });

  return { compactMode, modeWords, renderRows, showAvatars, showEventHost, showJoinAccount };
}
