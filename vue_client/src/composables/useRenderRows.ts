// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { ComputedRef, Ref } from 'vue';
import { computed } from 'vue';
import type { AwayState } from '../stores/networks.js';
import { ignoresClear, useBuffersStore } from '../stores/buffers.js';
import { scopeOf, useSettingsStore } from '../stores/settings.js';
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
import { isNoiseType } from '../../../shared/eventFilter.js';
import { currentEventMode } from '../lib/historyPaging.js';
import { smartHidesMode, type ModeChange } from '../../../shared/modes.js';
import type { MemberLike } from './useMemberActions.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { sameName } from '../utils/foldName.js';
import type { ReplyContext, ReplyParent } from '../../../shared/replies.js';
import type { BufferMessage } from '../stores/buffers.js';

export interface ChatMessage {
  id?: number | null;
  networkId: number;
  target: string;
  type: string;
  nick?: string;
  text?: string;
  time?: string;
  self?: boolean;
  // Held in the send queue, not yet sent (#1326).
  pending?: boolean;
  // A line still in this tab's outbox (lib/outbox.ts), by its id there.
  outboxId?: string;
  // Why the server would not take it. The row stays until sent again or dropped.
  notSent?: string;
  alt?: boolean;
  matched?: unknown;
  newNick?: string;
  kicked?: string;
  invited?: string;
  userhost?: string;
  // chghost (#591): the mask after the change; `userhost` holds the old one.
  newIdent?: string;
  newHost?: string;
  // extended-join (#508): the joiner's services account, when identified.
  account?: string | null;
  // System-buffer lines (#355): the network this line is about, if any.
  originNetworkId?: number | null;
  // Decrypted by RPE2E (removed in 2.9.0), on old rows. Its msgid is the
  // ciphertext's, so it takes no reply or reaction.
  e2e?: boolean;
  // Severity of a `type: 'e2e'` status line (FiSH).
  level?: 'info' | 'warn';
  // Relay-bot re-attribution (#277): `nick`/`text` hold the embedded speaker,
  // `relayBot` the bot's real nick, `relaySource` the source label if any.
  // Display clone only.
  relayBot?: string;
  relaySource?: string | null;
  // STATUSMSG (`@#chan`): the rank's symbol. The target is the channel (#1408).
  statusmsg?: string;
  // Sent to the user alone and shown in a channel (+channel-context, #1614).
  private?: boolean;
  // FiSH (#1607): read with the buffer's key; in the clear where there is a
  // key; encrypted and unreadable (cut short).
  fish?: boolean;
  fishPlain?: boolean;
  fishFailed?: boolean;
  // MODE rows: each change carries the class the server stamped on it
  // (`prefix` / `list` / `chan`); the browser never sees ISUPPORT.
  modes?: ModeChange[];
  // IRCv3 reply (#993): the answered line, resolved server-side by msgid
  // within the buffer.
  replyTo?: ReplyContext;
  // Deleted line (#1013), on rows read back; a live deletion is in the
  // redactions store.
  redaction?: Redaction;
  // A deleted line's words while revealed (#1593). Display clone only; never
  // in `text`, which previews, attachments and the copied log read.
  revealedText?: string;
  // A reply's text before its address was stripped, for the copied log (#608).
  // Display clone only.
  addressedText?: string;
  msgid?: string;
  [key: string]: unknown;
}

export interface RenderRow {
  m?: ChatMessage;
  // A reply's answered line (#993): null when unavailable, absent on a non-reply.
  replyParent?: ReplyParent | null;
  // The row before already shows this reply's quote.
  replyContinued?: boolean;
  alt?: boolean;
  key: string | number;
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
  consolidation?: boolean;
  groups?: ConsolidationGroup[];
  time?: string;
  firstId?: number | string | null;
  lastId?: number | string | null;
  // The rows the summary folded, and whether they are drawn under it (#1430).
  rows?: readonly RenderRow[];
  expanded?: boolean;
  // Set by collapseDisplay.
  continuationAuthor?: boolean;
  continuationTime?: boolean;
  // A NOHIGHLIGHT ignore rule matched (#301).
  nohilight?: boolean;
  // The row whose action menu is open.
  selected?: boolean;
  // Server stamp (m.matched) or live client evaluation (#349).
  highlight?: boolean;
}

// How long away/back markers stay once the user is back.
const PRESENCE_MARKER_TTL_MS = 30 * 60 * 1000;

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

  // The buffer's own value for a setting, or its network's, comes first (#1768).
  const scope = computed(() => scopeOf(buffer.value));

  // The event-noise tier (#666), per device class.
  const eventMode = computed(() => currentEventMode(scope.value));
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

  // The `none` tier leaves no event rows to fold.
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

  // `compact` is the `modern` layout: a two-line stack (head: who + time, body
  // below) on headed rows. A mobile-width viewport is always compact: the grid
  // does not fit a phone.
  const compactMode = computed(
    () => isMobile.value || settings.effectiveFor('look.message.layout', scope.value) === 'modern',
  );

  // Compact forces author collapsing, for every headed type (#1180): the head is
  // the only place the nick appears. It ignores timestamp collapsing: the time
  // lives on the head.
  const effectiveCollapseAuthors = computed(
    () => compactMode.value || collapseAuthorsEnabled.value,
  );
  // Avatars (#607) are compact-only: the standard grid has no column for them.
  const showAvatars = computed(
    () => compactMode.value && settings.effectiveFor('look.message.avatars', scope.value) === true,
  );
  const effectiveCollapseTimestamps = computed(
    () => !compactMode.value && collapseTimestampsEnabled.value,
  );

  // Types that take zebra striping. Parity is stored server-side on messages.alt,
  // computed at insert time across only these types.
  const STRIPED_TYPES = new Set(['message', 'action', 'notice']);

  // Keeps display clones stable across appends, so their segment cache and child
  // props are reused.
  const displayByMessage = new WeakMap<ChatMessage, ChatMessage>();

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
  // A relayed or deleted reply's quote is rebuilt each pass (useReplyQuote), so
  // it is compared by content.
  function sameRow(a: RenderRow, b: RenderRow): boolean {
    const { replyParent: quoteA, ...restA } = a;
    const { replyParent: quoteB, ...restB } = b;
    if (!sameFields(restA, restB)) return false;
    return quoteA === quoteB || (!!quoteA && !!quoteB && sameFields(quoteA, quoteB));
  }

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

    const lastSpokeOf = (nick: string): number | undefined =>
      buf?.speakers[nick.toLowerCase()]?.lastTime;
    const spokeRecently = (nick: string, at: number): boolean => {
      const lastSpoke = lastSpokeOf(nick);
      return lastSpoke != null && lastSpoke <= at && at - lastSpoke <= delayMs;
    };
    // Own churn is never hidden. A rename checks both nicks: nick rows carry no self
    // flag, and the own-nick update can land before the row renders.
    const isOurs = (m: ChatMessage): boolean =>
      nickIsSelf(m.nick ?? '') || nickIsSelf(m.newNick ?? '');

    const dividerAfterId = buf?.dividerAfterId || 0;
    // 0 is no pointer or a brand-new buffer: nothing to mark.
    let dividerInserted = dividerAfterId === 0;
    // The marker as it stood when nobody was left at this client
    // (buffers.pauseReading), drawn until a row is shown past the new boundary.
    const heldAfterId = buf?.dividerHeldId || 0;
    let heldIdx = heldAfterId > 0 && heldAfterId < dividerAfterId ? -1 : null;

    // /clear marker, suppressed while the buffer is detached so a search or
    // highlight jump shows the context around its anchor.
    const clearedBeforeId = !buf || ignoresClear(buf) ? 0 : buf.clearedBeforeId || 0;
    const clearedAt = !buf || ignoresClear(buf) ? null : buf.clearedAt || null;
    let clearedInserted = !clearedAt;
    const pushClearedDivider = () => {
      if (!clearedAt) return;
      out.push({ divider: 'cleared', clearedAt, key: 'cleared-divider' });
    };

    // Away/back dividers anchor by message time, not id: prepended history has
    // insertion-order ids.
    const aw = awayState.value;
    const awaySinceMs = aw?.since ? Date.parse(aw.since) : null;
    const backAtMs = aw?.backAt ? Date.parse(aw.backAt) : null;
    const presenceExpired = backAtMs != null && now.value - backAtMs > PRESENCE_MARKER_TTL_MS;
    let awayInserted = !awaySinceMs || presenceExpired;
    let backInserted = !backAtMs || presenceExpired;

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
      const m = list[i] as ChatMessage;
      const key = m.id ?? `live:${i}`;
      let hidden = false;

      if (clearedBeforeId > 0 && m.id != null && Number(m.id) <= clearedBeforeId) continue;

      // `none` tier (#666): every event row goes, own ones included. Kicks, topic
      // changes and invites are outside NOISE_TYPES and still render. Runs before
      // the dividers below, so they anchor to the first row that is shown.
      if (hideAllEvents && isNoiseType(m.type)) continue;

      // A `usermode` row has no text and would draw blank (#1518); old history
      // still holds them.
      if (m.type === 'usermode') continue;

      // Render-time ignore filter (#301); own lines are never hidden. A NOHIGHLIGHT
      // rule suppresses the highlight tint instead of hiding, including on backlog
      // the server stamped before the rule existed.
      let rowNohilight = false;
      if (!m.self && m.nick && networkId) {
        const verdict = ignores.evaluate(networkId, {
          nick: m.nick,
          userhost: m.userhost ?? null,
          target: bufTarget,
          // A deleted line is judged by what it said (#1593), so one a pattern rule
          // hid does not return as a placeholder.
          text: m.text || redactions.get(m)?.text || '',
          type: m.type,
          isDm: bufIsDm,
        });
        if (verdict.hide) continue;
        rowNohilight = verdict.nohilight;
      }

      // The live tint follows the current rules (#349), so adding or removing a rule
      // updates scrollback. The server stamp is the fallback until the rule store loads.
      let rowHighlight = !!m.matched;
      // A reply to an own line is a highlight with no rule behind it (#993). The
      // server's stamp decides, not replyTo.parent, which can be gone (retention) or
      // stored after the reply.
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

      const mTimeMs = Date.parse(m.time ?? '') || 0;

      if (filterOn && m.nick && !m.self) {
        if (m.type === 'mode') {
          // A MODE row is judged on the nicks it acted on, not its sender, which is
          // usually ChanServ or an op bot that never speaks. weechat does the same
          // (irc-mode.c). The decision is shared so iOS reaches the same verdict.
          if (
            fMode &&
            smartHidesMode(m.modes, m.nick, ownNickLc, (nick) => spokeRecently(nick, mTimeMs))
          ) {
            hidden = true;
          }
        } else {
          const filterable =
            (m.type === 'join' && fJoin) ||
            // chghost rides the quit toggle (#591): the same churn from silent
            // lurkers, e.g. identifying to services after a netsplit.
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
            // Unmasking is joins only, as weechat scopes smart_filter_join_unmask.
            // Judged by the old nick only: renameMember copies a speaker's entry rather than
            // moving it, so the old nick still holds the actor's lines; asking the new nick
            // too would credit an earlier holder's.
            if (!spokeRecently(m.nick, mTimeMs) && !unmasked) hidden = true;
          }
        }
      }

      if (hidden) continue;

      // The cleared divider goes above the date line.
      if (!clearedInserted) {
        pushClearedDivider();
        clearedInserted = true;
      }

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
      // The unread divider goes before the first visible row past the boundary; the
      // exact-id row may be filtered out.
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
      // Relay-bot re-attribution (#277): a relay bot's `[source] <nick> message` line
      // shows its embedded speaker as author, on a clone so the stored row keeps the
      // bot's nick and text. Speech and /me only (#1684), never a notice.
      // Highlights and ignores ran above on the raw line, a superset of the embedded text.
      // The line's deletion (#1013), if any. Network lines only: the system buffer's
      // rows have an id space of their own.
      const redaction = networkId != null ? redactions.get(m) : undefined;
      let mDisplay = m;
      // What a deleted line said, as it would have been drawn (#1593).
      let deletedWords = redaction?.text;
      {
        // Chained bridges (#801) included. A deleted line read back has no text on
        // the row; its kept words say who a relay was speaking for.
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
      // A deleted line shows its placeholder in place of its words, and the words
      // under it while revealed.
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
        // One quote for a split reply: obby and goguma tag every chunk, Lurker and
        // halloy the first. Only within one run of the same speaker (collapseDisplay's
        // author window).
        const prev = out[out.length - 1]?.m;
        // Non-negative: a bouncer replay can stamp a row older than the one above it,
        // and that is a new reply.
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
        // Every copied field is compared, so metadata edits (time, reply context,
        // reactions) reach the row.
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

    // Presence timestamps newer than every loaded message: the markers go at the end.
    if (!awayInserted) pushAwayDivider();
    if (!backInserted) pushBackDivider();
    // Everything loaded was cleared, or the buffer is empty: the divider still
    // shows so the clear can be undone.
    if (!clearedInserted) pushClearedDivider();

    // Dividers break consolidation runs. Recent speakers make the name cap prefer
    // nicks the reader knows.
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
    // Tags rows in place; a tagged row renders empty prefix/time cells.
    if (effectiveCollapseAuthors.value || effectiveCollapseTimestamps.value) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      collapseDisplay(final as any, {
        collapseAuthors: effectiveCollapseAuthors.value,
        // Compact folds every headed type (#1180); the standard layout folds
        // plain messages only.
        collapseTypes: compactMode.value ? headedType : undefined,
        authorOf: (m) => headAuthor(m as ChatMessage | undefined),
        authorWindowMs: collapseAuthorsWindowMs.value,
        collapseTimestamps: effectiveCollapseTimestamps.value,
        formatTime: (iso) => time(iso),
      });
    }
    // A row unchanged from the previous draw is replaced by that draw's object, so
    // its MessageRow has nothing new to draw (#1639).
    const kept = new Map<string | number, RenderRow>();
    // Carried on the row: if each row read it, opening a menu would redraw all
    // of them.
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
