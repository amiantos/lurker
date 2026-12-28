<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Row for a message shown outside its buffer (search results, highlights,
  bookmarks).
-->

<template>
  <li class="row" @click="$emit('jump', message)">
    <div class="head">
      <div class="where">
        <template v-if="targetLabel"
          ><span class="net">{{ networkLabel }}/</span
          ><span class="target">{{ targetLabel }}</span></template
        >
        <span v-else class="net">{{ networkLabel }}</span>
      </div>
      <div class="meta">
        <span class="when"
          ><span v-if="unread" class="unread-dot" role="img" title="Unread" aria-label="Unread"
            >● </span
          ><span class="time" :title="timeTitle">{{ time }}</span></span
        >
        <button
          v-if="removable"
          type="button"
          class="remove"
          title="Remove"
          aria-label="Remove"
          @click.stop="$emit('remove', message)"
        >
          <XIcon />
        </button>
      </div>
    </div>
    <div v-if="reaction != null" class="body">
      <span class="nick" :style="nickStyle">{{ message.nick }}</span>
      <span class="sep">|</span>
      <span class="reaction">{{ reaction }}</span>
      <span class="text"> on “{{ message.text ?? '' }}”</span>
    </div>
    <div v-else class="body">
      <!-- Static: the row's click already jumps to the reply (#998). -->
      <ReplyQuote
        v-if="message.replyTo"
        :parent="shown.parent"
        :network-id="message.networkId"
        static
      />
      <span class="nick" :style="nickStyle">{{ line.nick }}</span>
      <span class="sep">|</span>
      <span v-if="deleted" class="text deleted">{{ deleted }}</span>
      <span v-else class="text"
        ><span
          v-if="message.private"
          class="only-you"
          title="Sent to you privately. Nobody else in the channel saw it."
          >(only visible to you)</span
        ><span v-if="line.relaySource" class="relay-via" :title="`Relayed via ${line.relayBot}`"
          >[{{ line.relaySource }}] </span
        ><LinkedText :text="shown.text"
      /></span>
    </div>
  </li>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { CSSProperties } from 'vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useNickColors } from '../../composables/useNickColors.js';
import { formatTimestamp } from '../../utils/timestamp.js';
import { userDate } from '../../utils/userClock.js';
import { is12Hour, theirTimeTitle } from '../../utils/timeZone.js';
import LinkedText from './LinkedText.vue';
import ReplyQuote from './ReplyQuote.vue';
import { useReplyQuote } from '../../composables/useReplyQuote.js';
import { useRelayBotsStore } from '../../stores/relayBots.js';
import { useRedactionsStore } from '../../stores/redactions.js';
import type { ReplyContext } from '../../../../shared/replies.js';
import { redactionLabel } from '../../../../shared/redaction.js';
import type { Redaction } from '../../../../shared/redaction.js';
import { XIcon } from '@lucide/vue';

export interface HistoryMessage {
  id?: number | string | null;
  networkId: number;
  target: string;
  nick: string;
  text?: string;
  time?: string;
  self?: boolean;
  networkName?: string;
  type?: string;
  // An IRCv3 reply's quote, resolved by the server (#998).
  replyTo?: ReplyContext;
  // Set when the line was deleted (#1013).
  redaction?: Redaction;
  [key: string]: unknown;
}

const props = withDefaults(
  defineProps<{
    message: HistoryMessage;
    removable?: boolean;
    // Reactions tab: `message.nick` reacted with this on `message.text`.
    reaction?: string | null;
    // Past its buffer's read marker (#1529).
    unread?: boolean;
  }>(),
  { removable: false, reaction: null, unread: false },
);

defineEmits<{
  jump: [message: HistoryMessage];
  remove: [message: HistoryMessage];
}>();

const networks = useNetworksStore();
const settings = useSettingsStore();
const nicks = useNickColors();
const replyQuote = useReplyQuote();
const relayBots = useRelayBotsStore();
const redactions = useRedactionsStore();

// Placeholder for a deleted line (#1013), or null.
const deleted = computed(() => {
  const r = redactions.get(props.message);
  return r ? redactionLabel(r, props.message.nick) : null;
});

// A marked relay bot's line reads as the person inside the envelope (#996).
const line = computed(() => {
  const m = props.message;
  // The store's redaction lets a deleted relay line still name who it spoke
  // for (#1593).
  const relayed = relayBots.unwrap(m.networkId, { ...m, redaction: redactions.get(m) });
  if (!relayed) return { nick: m.nick, text: m.text ?? '', type: m.type, self: m.self };
  return {
    nick: relayed.nick,
    text: relayed.text,
    type: relayed.action ? 'action' : m.type,
    // Own nick on the row's network, not the open buffer's. Marked bots only:
    // anyone can take a RELAYMSG name (#1700).
    self: !relayed.bot && networks.isOwnNick(m.networkId, relayed.nick),
    relayBot: relayed.bot ?? m.nick,
    relaySource: relayed.source,
  };
});

// A reply's text drops the address its quote makes redundant.
const shown = computed(() => {
  const m = props.message;
  if (!m.replyTo) return { parent: null, text: line.value.text };
  return replyQuote.shownReply(m.replyTo, line.value, m.networkId, m.target);
});

const tsFormat = computed(() => settings.effective('look.buffer.time_format'));
const selfColor = computed(() => nicks.selfColorOn(props.message.networkId));

// The line's time on its author's clock, where their zone is known (#1450).
const timeTitle = computed(() => {
  const { nick, self, relayBot } = line.value;
  // Not a relayed author's: the zone would be that of whoever shares their nick here.
  if (!nick || self || relayBot) return undefined;
  const zone = networks.metadataFor(props.message.networkId, nick)?.tz;
  return zone
    ? theirTimeTitle(
        nick,
        props.message.time,
        zone,
        is12Hour(tsFormat.value as string),
        String(settings.effective('look.buffer.date_format') ?? ''),
      )
    : undefined;
});

// A bare HH:mm is ambiguous outside a buffer, so the date is prepended unless
// the user's format already has a year.
const time = computed(() => {
  const fmt = tsFormat.value as string;
  const iso = props.message.time ?? '';
  const t = formatTimestamp(iso, fmt);
  if (fmt && /YYYY/.test(fmt)) return t;
  const d = userDate(iso);
  if (!d) return t;
  return t ? `${d} ${t}` : d;
});

const networkLabel = computed((): string => {
  const m = props.message;
  return (
    (m.networkName as string | undefined) ||
    networks.networks.find((n) => n.id === m.networkId)?.name ||
    `net:${m.networkId}`
  );
});

// The `:server:<id>` pseudo-target renders as the network name alone.
const targetLabel = computed(() => {
  const t = props.message.target;
  if (!t || t.startsWith(':server:')) return '';
  return t;
});

const nickStyle = computed((): CSSProperties | null => {
  if (line.value.self) return { color: selfColor.value };
  const c = nicks.color(line.value.nick, line.value.relayBot ? null : props.message.networkId);
  return c ? { color: c } : null;
});
</script>

<style scoped>
/* Sent to the user alone and shown in a channel (+channel-context, #1614). */
.only-you {
  color: var(--fg-muted);
  margin-right: 1ch;
  white-space: nowrap;
}
.text.deleted {
  color: var(--fg-muted);
  font-style: italic;
}
.row {
  /* No horizontal padding: the list's scroll container already insets to the
     card's content edge. */
  padding: var(--space-4) 0 var(--space-8);
  border-bottom: 1px solid var(--border);
  margin-bottom: var(--space-4);
  cursor: pointer;
}

.head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-4);
  color: var(--fg-muted);
  margin-bottom: var(--space-3);
}
.meta {
  display: flex;
  align-items: baseline;
  gap: var(--space-5);
  flex-shrink: 0;
}
.remove {
  background: none;
  border: none;
  padding: 0;
  font: inherit;
  color: var(--accent);
  cursor: pointer;
}
.remove:hover {
  color: var(--bad);
}
.unread-dot {
  color: var(--buffer-highlight);
}
.where {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.net {
  color: var(--fg-muted);
}
.target {
  color: var(--accent);
}
.time {
  flex-shrink: 0;
}

.body {
  white-space: pre-wrap;
  word-break: break-word;
}
.relay-via {
  color: var(--fg-muted);
}
.sep {
  color: var(--border);
  margin: 0 0.5ch;
}
.text {
  color: var(--fg-muted);
}
.row:hover .text {
  color: var(--fg);
}
</style>
