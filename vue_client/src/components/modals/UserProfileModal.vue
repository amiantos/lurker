<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Renders the cached whois entry at once and overwrites it when the fresh
  reply arrives.
-->

<template>
  <AppModal word="profile" size="md" @close="onClose">
    <template #title>
      <h2>
        <span
          class="dot"
          :class="presenceClass"
          role="img"
          :aria-label="presenceLabel"
          :title="presenceLabel"
        ></span
        >{{ nick }}<span v-if="awayMessage" class="away">&nbsp;({{ awayMessage }})</span>
      </h2>
    </template>

    <div class="body">
      <section v-if="hasDetails" ref="details" class="section">
        <!-- Served through the media proxy, never the origin (#607). -->
        <img v-if="meta?.avatarUrl" class="avatar" :src="meta.avatarUrl" alt="" />
        <!-- Each row's data-row names its entry in `rows`, for the copy (#1736). -->
        <dl>
          <template v-if="meta?.displayName">
            <dt data-row="display">Display name</dt>
            <dd data-row="display"><RenderSegments :segments="displayNameSegments" /></dd>
          </template>
          <template v-if="whois?.real_name">
            <dt data-row="real">Real name</dt>
            <dd data-row="real">{{ whois.real_name }}</dd>
          </template>
          <template v-if="meta?.pronouns">
            <dt data-row="pronouns">Pronouns</dt>
            <dd data-row="pronouns">{{ meta.pronouns }}</dd>
          </template>
          <template v-if="meta?.status">
            <dt data-row="status">Status</dt>
            <dd data-row="status">{{ meta.status }}</dd>
          </template>
          <template v-if="localTime">
            <dt data-row="time">Local time</dt>
            <dd data-row="time">{{ localTime }} <span class="muted">({{ meta?.tz }})</span></dd>
          </template>
          <template v-if="meta?.homepage">
            <dt data-row="homepage">Homepage</dt>
            <dd data-row="homepage">
              <a class="msg-link" :href="meta.homepage" target="_blank" rel="noreferrer noopener">{{
                meta.homepage
              }}</a>
            </dd>
          </template>
          <template v-if="hostmask">
            <dt data-row="hostmask">Hostmask</dt>
            <dd data-row="hostmask">
              <code>{{ hostmask }}</code>
              <button type="button" class="link inline" title="Copy hostmask" @click="copyHostmask">
                <CopyIcon />
              </button>
            </dd>
          </template>
          <template v-if="actualHost">
            <dt data-row="from">Connected from</dt>
            <dd data-row="from">
              <code>{{ actualHost }}</code>
            </dd>
          </template>
          <template v-if="account">
            <dt data-row="account">Account</dt>
            <dd data-row="account">{{ account }}</dd>
          </template>
          <template v-if="whois?.server">
            <dt data-row="server">Server</dt>
            <dd data-row="server">
              {{ whois.server }}
              <span v-if="whois.server_info" class="muted">({{ whois.server_info }})</span>
            </dd>
          </template>
          <template v-if="idleLabel">
            <dt data-row="idle">Idle</dt>
            <dd data-row="idle">{{ idleLabel }}</dd>
          </template>
          <template v-if="signonLabel">
            <dt data-row="signon">Signed on</dt>
            <dd data-row="signon">{{ signonLabel }}</dd>
          </template>
          <template v-if="alsoLines.length">
            <dt data-row="also">Also</dt>
            <dd data-row="also" class="also">
              <span v-for="(segments, i) in alsoLines" :key="i"
                ><RenderSegments :segments="segments"
              /></span>
            </dd>
          </template>
          <template v-if="channelsList.length">
            <dt data-row="channels">Channels</dt>
            <dd data-row="channels" class="channels">
              <button
                v-for="ch in channelsList"
                :key="ch.name"
                type="button"
                class="link channel"
                @click="onChannelClick(ch.name)"
              >
                <span class="ch-prefix">{{ ch.prefix }}</span>{{ ch.name }}
              </button>
            </dd>
          </template>
        </dl>
        <div v-if="chips.length" class="chips">
          <span v-for="c in chips" :key="c.label" :class="['chip', c.tone]">
            <component :is="c.icon" v-if="c.icon" /> {{ c.label }}
          </span>
        </div>
      </section>

      <section v-if="statusLine === 'not-found'" class="section status">
        <p class="muted"><CircleQuestionMarkIcon /> {{ nick }} isn't on this network.</p>
      </section>
      <section v-else-if="statusLine === 'waiting'" class="section status">
        <p class="muted"><LoaderCircleIcon class="icon-spin" /> Waiting for whois reply…</p>
      </section>
      <!-- Your own profile shows the note alone; its metadata goes through Edit Profile (#1189). -->
      <section class="section note-section" :class="{ divided: hasDetails || !!statusLine }">
        <NickMetadataEditor :network-id="networkId" :nick="nick" :metadata="!isSelf" />
      </section>
    </div>

    <footer class="modal-footer">
      <!-- A DM to an offline peer would bounce. -->
      <button
        v-if="!isOffline && !isSelf"
        type="button"
        class="btn-secondary"
        title="Send DM"
        @click="onSendDm"
      >
        <MailIcon /> <span class="label">Send DM</span>
      </button>
      <button
        v-if="isSelf"
        type="button"
        class="btn-secondary"
        title="Edit your profile"
        :disabled="!profileEditor.canOpen(networkId)"
        @click="profileEditor.open(networkId)"
      >
        <UserPenIcon /> <span class="label">Edit profile</span>
      </button>
      <span class="spacer"></span>
      <button type="button" class="btn-secondary" title="More actions" @click="openMoreMenu">
        <EllipsisIcon /> <span class="label">More</span>
      </button>
    </footer>

    <IgnoreModal
      v-if="ignoreOpen"
      :nick="nick"
      :user="(whois?.ident as string | null) ?? null"
      :host="(whois?.hostname as string | null) ?? null"
      :network-id="networkId"
      @close="ignoreOpen = false"
    />
  </AppModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import AppModal from '../AppModal.vue';
import IgnoreModal from './IgnoreModal.vue';
import NickMetadataEditor from '../NickMetadataEditor.vue';
import { useWhoisStore } from '../../stores/whois.js';
import { useRelayBotsStore } from '../../stores/relayBots.js';
import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { socketSend } from '../../composables/useSocket.js';
import { userDateTime, userHour12 } from '../../utils/userClock.js';
import { timeInZone } from '../../utils/timeZone.js';
import { useNow } from '../../composables/useNow.js';
import { sameName } from '../../utils/foldName.js';
import { splitChannelToken } from '../../utils/memberPrefix.js';
import { formattingSegments } from '../../utils/nickColor.js';
import { touches, trimBlankEdges } from '../../lib/copyLog.js';
import { profileLines, profileRowsInSelection, type ProfileRow } from '../../lib/copyProfile.js';
import RenderSegments from '../messages/RenderSegments.vue';
import { isPeerAway, isPeerOffline, isPeerOnline } from '../../utils/peerPresence.js';
import {
  BadgeCheckIcon,
  BanIcon,
  BotIcon,
  CircleQuestionMarkIcon,
  CopyIcon,
  EllipsisIcon,
  InfoIcon,
  LoaderCircleIcon,
  LockIcon,
  MailIcon,
  RefreshCwIcon,
  SatelliteDishIcon,
  ShieldHalfIcon,
  UserPenIcon,
} from '@lucide/vue';
import type { LucideIcon } from '@lucide/vue';
import { dccActionItems } from '../../composables/dccActionItems.js';
import { useProfileEditor } from '../../composables/useProfileEditor.js';

const props = defineProps<{
  nick: string;
  networkId: number;
}>();

const whoisStore = useWhoisStore();
const relayBots = useRelayBotsStore();
const contextMenu = useContextMenu();
const networks = useNetworksStore();
const settings = useSettingsStore();
const profileEditor = useProfileEditor();
const buffers = useBuffersStore();
const ignoreOpen = ref(false);

const isRelay = computed(() => relayBots.isRelay(props.networkId, props.nick));

const entry = computed(() => whoisStore.entryFor(props.networkId, props.nick));
const whois = computed(() => entry.value?.data ?? null);

// A WHOIS's 760 lines land in the networks store too (#607).
const meta = computed(() => networks.metadataFor(props.networkId, props.nick));
const displayNameSegments = computed(() => formattingSegments(meta.value?.displayName ?? ''));
const now = useNow();
const hour12 = computed(() => userHour12() ?? null);
const localTime = computed(() => timeInZone(now.value, meta.value?.tz, hour12.value));

const selfNick = computed(() => networks.states[props.networkId]?.nick ?? null);
// Lowercased first, as the whois store's key is.
const isSelf = computed(() =>
  sameName(props.networkId, selfNick.value?.toLowerCase(), props.nick.toLowerCase()),
);

const peer = computed(() => networks.peerFor(props.networkId, props.nick));
const awayMessage = computed(() => {
  // The whois away line is only set if whois ran while the peer was away;
  // away-notify presence is more current.
  const fromPresence = peer.value?.awayMessage || '';
  if (fromPresence) return fromPresence;
  return (whois.value?.away as string) || '';
});

// Prefers the WHOIS account; without one, falls back to what extended-join /
// account-notify taught the nicklist (#508).
const account = computed(() => {
  const fromWhois = (whois.value?.account as string) || '';
  if (fromWhois) return fromWhois;
  return buffers.knownAccountFor(props.networkId, props.nick) || '';
});

const presenceClass = computed(() => {
  if (isPeerOffline(peer.value)) return 'offline';
  if (isPeerAway(peer.value) || awayMessage.value) return 'away';
  if (isPeerOnline(peer.value)) return 'online';
  // No presence data: the whois reply settles it (#818).
  if (isNotFound.value) return 'offline';
  if (whois.value) return 'online';
  return 'unknown';
});
const presenceLabel = computed(() => {
  switch (presenceClass.value) {
    case 'online':
      return 'Online';
    case 'away':
      return 'Away';
    case 'offline':
      return 'Offline';
    default:
      return 'Unknown';
  }
});

const isNotFound = computed(
  () => (whois.value as { error?: string } | null)?.error === 'not_found',
);
const isOffline = computed(() => isPeerOffline(peer.value) || isNotFound.value);

const hostmask = computed(() => {
  if (!whois.value) return '';
  const ident = (whois.value.ident as string) || '';
  const host = (whois.value.hostname as string) || '';
  if (!ident && !host) return '';
  return `${props.nick}!${ident || '*'}@${host || '*'}`;
});

// irc-framework keeps the username of a 338 and drops a 378's
// (`:is connecting from user@host ip`), so that one is read off the line. A `*`
// there says nothing.
function hostLineUser(raw: unknown, host: unknown): string {
  if (!Array.isArray(raw) || typeof host !== 'string' || !host) return '';
  for (const line of raw) {
    if (typeof line !== 'string' || !/^(?::\S+ )?378 /.test(line)) continue;
    const at = line.lastIndexOf(`@${host} `);
    const user = at === -1 ? '' : line.slice(line.lastIndexOf(' ', at) + 1, at);
    if (user && user !== '*') return user;
  }
  return '';
}

const actualHost = computed(() => {
  if (!whois.value) return '';
  const { actual_hostname: host, actual_ip: ip } = whois.value;
  const user = whois.value.actual_username || hostLineUser(whois.value.raw, host);
  return [user && host ? `${user}@${host}` : host, ip].filter(Boolean).join(' ');
});

interface Chip {
  label: string;
  // What a copy writes for it (#1736): the reply's own words where it has any.
  line: string;
  // A WHOIS fact, so part of the copied whois.
  whois?: boolean;
  tone: 'good' | 'neutral' | 'warn';
  icon?: LucideIcon;
}
const chips = computed<Chip[]>(() => {
  const out: Chip[] = [];
  const w = whois.value;
  if (w) {
    const said = (label: string, v: unknown) => {
      const text = typeof v === 'string' ? plain(v).trim() : '';
      return text ? `Also: ${text}` : `${label}: yes`;
    };
    const add = (label: string, v: unknown, tone: Chip['tone'], icon: LucideIcon) => {
      if (v) out.push({ label, line: said(label, v), whois: true, tone, icon });
    };
    add('TLS', w.secure, 'good', LockIcon);
    add('Bot', w.bot, 'neutral', BotIcon);
    add('IRC operator', w.operator, 'warn', ShieldHalfIcon);
    add('Help', w.helpop, 'neutral', InfoIcon);
    add('Registered', w.registered_nick, 'good', BadgeCheckIcon);
  }
  // Local user state, not a whois fact: shows without a whois reply.
  if (isRelay.value) {
    out.push({
      label: 'Relay bot',
      line: 'Relay bot: yes',
      tone: 'neutral',
      icon: SatelliteDishIcon,
    });
  }
  return out;
});

// Whois lines with no row of their own; `other` is any line irc-framework has
// no field for. The profile's WHOIS is kept out of the server buffer, so they
// show only here.
const alsoText = computed(() => {
  const w = whois.value;
  if (!w) return [];
  const list = (v: unknown): string[] =>
    (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x).trim()).filter(Boolean);
  return [
    ...list(w.operator),
    ...list(w.modes),
    ...list(w.certfps ?? w.certfp),
    ...list(w.special),
    // The code is its own parameter on the line, outside the text.
    ...list(w.country).map((line) =>
      // As a word of its own: "CA" is not said by "CANADA".
      w.country_code && !line.split(/[^\p{L}\p{N}]+/u).includes(String(w.country_code))
        ? `${line} (${w.country_code})`
        : line,
    ),
    ...list(w.asn),
    ...list(w.other),
  ];
});
const alsoLines = computed(() => alsoText.value.map((line) => formattingSegments(line)));

const idleLabel = computed(() => {
  const idle = whois.value?.idle;
  if (idle == null) return '';
  const n = Number(idle);
  if (!Number.isFinite(n)) return '';
  return humanDuration(n);
});

const signonLabel = computed(() => {
  const logon = whois.value?.logon;
  if (logon == null) return '';
  const n = Number(logon);
  if (!Number.isFinite(n)) return '';
  return userDateTime(new Date(n * 1000).toISOString());
});

// irc-framework returns `channels` as one space-separated string of
// prefix+name tokens, e.g. "@#foo +#bar #baz" (#1032).
const channelsList = computed(() => {
  const raw = (whois.value?.channels as string) || '';
  if (!raw) return [] as { prefix: string; name: string }[];
  const prefix = networks.prefixFor(props.networkId);
  return raw
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => splitChannelToken(token, prefix));
});

function plain(line: string): string {
  return formattingSegments(line)
    .map((seg) => seg.text)
    .join('');
}

// Rows, then chips. A chip can say what a row already did (an operator's line).
function copyLines(picked: ProfileRow[], pickedChips: Chip[]): string[] {
  return [...new Set([...profileLines(picked), ...pickedChips.map((c) => c.line)])];
}

// The rows as text, in the order drawn. A row here needs its <dt> and <dd> in
// the template, and the other way round.
const rows = computed<ProfileRow[]>(() => {
  const out: ProfileRow[] = [];
  const add = (id: string, label: string, values: unknown[], fromWhois = true) => {
    const kept = values.map((v) => String(v ?? '').trim()).filter(Boolean);
    if (kept.length) out.push({ id, label, values: kept, whois: fromWhois });
  };
  const m = meta.value;
  const w = whois.value;
  add('display', 'Display name', [plain(m?.displayName ?? '')], false);
  add('real', 'Real name', [w?.real_name]);
  add('pronouns', 'Pronouns', [m?.pronouns], false);
  add('status', 'Status', [m?.status], false);
  add('time', 'Local time', [localTime.value ? `${localTime.value} (${m?.tz})` : ''], false);
  add('homepage', 'Homepage', [m?.homepage], false);
  add('hostmask', 'Hostmask', [hostmask.value]);
  add('from', 'Connected from', [actualHost.value]);
  add('account', 'Account', [account.value]);
  add('server', 'Server', [
    w?.server ? `${w.server}${w.server_info ? ` (${w.server_info})` : ''}` : '',
  ]);
  add('idle', 'Idle', [idleLabel.value]);
  add('signon', 'Signed on', [signonLabel.value]);
  add('also', 'Also', alsoText.value.map(plain));
  add('channels', 'Channels', [channelsList.value.map((ch) => ch.prefix + ch.name).join(' ')]);
  return out;
});

// The More menu's copy: the reply as the card reads it, without the server
// name and numerics of the raw lines (#1736). `/raw WHOIS nick` still shows those.
const whoisText = computed(() => {
  if (!whois.value || isNotFound.value) return '';
  const lines = copyLines(
    rows.value.filter((row) => row.whois),
    chips.value.filter((c) => c.whois),
  );
  if (!lines.length) return '';
  if (awayMessage.value) lines.unshift(`Away: ${awayMessage.value}`);
  return [`Nick: ${props.nick}`, ...lines].join('\n');
});

// A selection across rows copies as `Label: value` lines. On the document, as
// MessageList's is: a copy is dispatched where the focus is.
const details = ref<HTMLElement | null>(null);

// The part of `range` inside `el`.
function within(range: Range, el: Element): Range {
  const part = document.createRange();
  part.selectNodeContents(el);
  if (!range.intersectsNode(el)) {
    part.collapse(true);
    return part;
  }
  if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
    part.setStart(range.startContainer, range.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) {
    part.setEnd(range.endContainer, range.endOffset);
  }
  return part;
}
function onDocumentCopy(e: ClipboardEvent): void {
  const root = details.value;
  const selection = window.getSelection();
  if (!root || !e.clipboardData || !selection || selection.isCollapsed) return;
  const field = e.target;
  if (
    (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) &&
    (field.selectionStart === null || field.selectionStart !== field.selectionEnd)
  ) {
    return;
  }
  // Firefox can hold several ranges: first one's start to the last one's end.
  const range = selection.getRangeAt(0).cloneRange();
  const tail = selection.getRangeAt(selection.rangeCount - 1);
  range.setEnd(tail.endContainer, tail.endOffset);
  // The rows and their chips. A selection may run past them over blank space
  // (a drag's end, a triple-click's); one with words from elsewhere is not ours.
  if (range.collapsed || range.toString().trim() !== within(range, root).toString().trim()) {
    return;
  }
  const picked = profileRowsInSelection(root, range);
  if (!picked.ids.length) return;
  const chipEls = Array.from(root.querySelectorAll('.chip'));
  const pickedChips = chips.value.filter((_, i) => chipEls[i] && touches(range, chipEls[i]));
  let text: string;
  if (picked.withinCell && !pickedChips.length) {
    // The browser's text, less the line breaks a triple-click adds.
    const own = selection.toString();
    text = trimBlankEdges(own);
    if (!text || text === own) return;
  } else {
    text = copyLines(
      rows.value.filter((row) => picked.ids.includes(row.id)),
      pickedChips,
    ).join('\n');
    if (!text) return;
  }
  e.clipboardData.setData('text/plain', text);
  e.preventDefault();
}
onMounted(() => document.addEventListener('copy', onDocumentCopy));
onBeforeUnmount(() => document.removeEventListener('copy', onDocumentCopy));

const isLookingUp = computed(() => whoisStore.isRefreshing(props.networkId, props.nick));

// A cached not-found is stale once a refresh is out, so it shows 'waiting' (#818).
// A MONITOR-offline peer gets no line: the presence dot says it. That test reads
// isPeerOffline, not isOffline, which would blank the modal on a not-found mid-refresh.
const statusLine = computed<'not-found' | 'waiting' | null>(() => {
  if (isNotFound.value && !isLookingUp.value) return 'not-found';
  if (hasDetails.value) return null;
  if (isNotFound.value) return 'waiting';
  return isPeerOffline(peer.value) ? null : 'waiting';
});

const hasDetails = computed(
  () =>
    !!(
      meta.value &&
      (meta.value.displayName ||
        meta.value.avatarUrl ||
        meta.value.pronouns ||
        meta.value.status ||
        meta.value.tz ||
        meta.value.homepage)
    ) ||
    !!(
      whois.value &&
      (whois.value.real_name ||
        hostmask.value ||
        actualHost.value ||
        whois.value.account ||
        whois.value.server ||
        idleLabel.value ||
        signonLabel.value ||
        alsoLines.value.length ||
        channelsList.value.length)
    ),
);

function humanDuration(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  const min = Math.floor(seconds / 60);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const rm = min % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

function onClose() {
  whoisStore.closeViewer();
}

function onSendDm() {
  if (isSelf.value) return;
  buffers.openDm(props.networkId, props.nick);
  whoisStore.closeViewer();
}

function onIgnore() {
  if (isSelf.value) return;
  ignoreOpen.value = true;
}

function onSetRelay(mark: boolean) {
  // Uses the built-in envelope formats; a custom pattern goes through
  // `/relay add <nick> <pattern>` (#277).
  if (isSelf.value) return;
  relayBots.setRelay(props.networkId, props.nick, mark);
}

// Built on open so toggle labels and presence-gated entries reflect current state.
function openMoreMenu(e: MouseEvent) {
  const items: ContextMenuItem[] = [];
  if (!isOffline.value && !isSelf.value) {
    items.push({ label: 'Ignore…', icon: BanIcon, onClick: onIgnore });
  }
  if (!isOffline.value && !isSelf.value) {
    const section = dccActionItems(props.networkId, props.nick, {
      before: () => whoisStore.closeViewer(),
    });
    if (section.length) items.push(...section, { divider: true });
  }
  if (!isSelf.value) {
    // Captured so the action matches the label however long the menu stays open (#1136).
    const marked = isRelay.value;
    items.push({
      label: marked ? 'Unmark relay bot' : 'Mark relay bot',
      icon: SatelliteDishIcon,
      onClick: () => onSetRelay(!marked),
    });
  }
  if (whoisText.value) {
    items.push({ label: 'Copy whois', icon: CopyIcon, onClick: copyWhois });
  }
  items.push({ label: 'Refresh', icon: RefreshCwIcon, onClick: onRefresh });
  const btn = e.currentTarget as Element | null;
  if (btn) {
    const rect = btn.getBoundingClientRect();
    contextMenu.open(items, rect.left, rect.bottom + 2, btn);
  } else {
    contextMenu.open(items, e.clientX, e.clientY);
  }
}

function onChannelClick(channel: string) {
  // Focused now if it is held, else once the join is confirmed.
  buffers.joinOrToast(props.networkId, channel);
  whoisStore.closeViewer();
}

function onRefresh() {
  socketSend({
    type: 'raw',
    networkId: props.networkId,
    line: `WHOIS ${props.nick}`,
    profile: true,
  });
}

function copyHostmask() {
  const text = hostmask.value;
  if (!text) return;
  // The clipboard API can be missing, and writeText rejects when permission is denied.
  navigator.clipboard?.writeText(text).catch(() => {});
}

function copyWhois() {
  const text = whoisText.value;
  if (!text) return;
  navigator.clipboard?.writeText(text).catch(() => {});
}
</script>

<style scoped>
.body {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  overflow-y: auto;
  flex: 1;
  min-height: 0;
  /* Breaks out of the card padding so the scrollbar sits against the card border. */
  margin: 0 calc(-1 * var(--card-pad-x));
  padding: 0 var(--card-pad-x) var(--space-7);
}

.dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--fg-muted);
  margin-right: var(--space-3);
  vertical-align: middle;
}
.dot.online {
  background: var(--good);
}
.dot.away {
  background: var(--warn);
}
.dot.offline {
  background: var(--bad);
}
.dot.unknown {
  background: var(--fg-muted);
}
/* Exempt from the title's lowercase transform so the message reads verbatim. */
.away {
  color: var(--warn);
  text-transform: none;
}

.note-section.divided {
  border-top: 1px solid var(--border);
  padding-top: var(--space-7);
}

.avatar {
  float: right;
  width: 4em;
  height: 4em;
  object-fit: cover;
  border-radius: var(--radius-md);
  margin: 0 0 var(--space-3) var(--space-5);
}
dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  column-gap: var(--space-7);
  row-gap: var(--space-3);
  margin: 0;
}
dt {
  color: var(--fg-muted);
  font-weight: 400;
}
dd {
  margin: 0;
  color: var(--fg);
  min-width: 0;
  word-break: break-word;
}
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: var(--bg-soft);
  padding: 1px 6px;
}
.muted {
  color: var(--fg-muted);
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin-top: var(--space-5);
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  border: 1px solid var(--border);
  padding: var(--space-1) var(--space-4);
  border-radius: var(--radius-pill);
  color: var(--fg);
}
.chip.good {
  border-color: var(--good);
  color: var(--good);
}
.chip.warn {
  border-color: var(--warn);
  color: var(--warn);
}

.also {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.channels {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-5);
}
.channel {
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  padding: 0;
  font: inherit;
}
.channel:hover {
  text-decoration: underline;
}
.ch-prefix {
  color: var(--fg-muted);
  margin-right: 1px;
}

.link.inline {
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  font: inherit;
  padding: 0 var(--space-2);
}
.link.inline:hover {
  text-decoration: underline;
}
</style>
