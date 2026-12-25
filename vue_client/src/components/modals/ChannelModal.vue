<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  A channel's topic, modes and lists (#727), drawn from the network's modeSpec.
  Anyone can read it. Editing modes and lists takes op by PREFIX rank; the topic
  takes halfop only under +t. A server refusal shows here.
-->

<template>
  <AppModal :word="target" :title="target" size="lg" fill-height @close="$emit('close')">
    <template v-if="createdLabel" #subtitle>{{ createdLabel }}</template>
    <TabStrip v-model="activeTab" :tabs="tabs" label="Channel settings" />

    <form v-if="activeTab === 'settings'" class="modal-form" @submit.prevent="save">
      <div class="body">
        <section class="field">
          <span class="label-text">Topic</span>
          <textarea
            v-if="canSetTopic"
            :value="topicShown"
            rows="3"
            spellcheck="true"
            @input="onTopicInput"
          ></textarea>
          <p v-else-if="topic" class="topic-text"><LinkedText :text="topic" /></p>
          <!-- Parted: only the last-seen state is known, not that the topic is empty. -->
          <p v-else-if="!joined" class="muted">Join the channel to see its topic.</p>
          <p v-else class="muted">No topic set.</p>
          <p v-if="topicMeta || topicCounter" class="meta">
            <span>{{ topicMeta }}</span>
            <span v-if="topicCounter" :class="{ over: topicOver }">{{ topicCounter }}</span>
          </p>
        </section>

        <hr class="divider" />
        <section class="field">
          <span class="label-text">Modes</span>
          <p v-if="!spec" class="muted">Modes show once the network is connected.</p>
          <p v-else-if="!joined" class="muted">Join the channel to see its modes.</p>
          <template v-else>
            <p v-if="!canEditModes" class="muted">Only channel operators can change modes.</p>
            <p v-if="!canEditModes && !visibleRows.length" class="muted">No modes set.</p>
            <ul v-if="namedRows.length" class="modes">
              <li v-for="row in namedRows" :key="row.letter" class="mode-row">
                <ChannelModeRow v-bind="rowBinding(row)" />
              </li>
            </ul>
            <!-- Unnamed letters are folded; the summary shows which are set. -->
            <details v-if="otherRows.length" class="other" :open="!canEditModes">
              <summary>
                Other modes
                <span v-if="otherSetLetters" class="tag">+{{ otherSetLetters }}</span>
              </summary>
              <ul v-if="otherParams.length" class="modes">
                <li v-for="row in otherParams" :key="row.letter" class="mode-row">
                  <ChannelModeRow v-bind="rowBinding(row)" />
                </li>
              </ul>
              <ul v-if="otherFlags.length" class="modes bare">
                <li v-for="row in otherFlags" :key="row.letter">
                  <label class="toggle">
                    <input
                      type="checkbox"
                      :checked="shown(row.letter).on"
                      :disabled="!canEditModes"
                      @change="setOn(row.letter, ($event.target as HTMLInputElement).checked)"
                    />
                    <span>+{{ row.letter }}</span>
                  </label>
                </li>
              </ul>
            </details>
          </template>
        </section>

        <p v-if="saveError" class="error">{{ saveError }}</p>
        <p v-for="err in serverErrors" :key="err" class="error">{{ err }}</p>
      </div>
      <footer class="modal-footer">
        <button type="button" class="btn-secondary" @click="$emit('close')">Close</button>
        <button
          v-if="canSetTopic || canEditModes"
          type="submit"
          class="btn-primary"
          :disabled="!dirty || saving"
        >
          Save
        </button>
      </footer>
    </form>

    <div v-else class="list-pane">
      <div class="body">
        <form v-if="canEditModes" class="add" @submit.prevent="addEntry">
          <input
            :value="newMask"
            type="text"
            placeholder="nick!user@host"
            :aria-label="`Add to ${activeList?.label}`"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            @input="onMaskInput"
            @keydown.enter="blockImeEnter"
          />
          <button type="submit" class="btn-secondary" :disabled="!newMask.trim() || listBusy">
            Add
          </button>
        </form>
        <p v-if="listActionError" class="error">{{ listActionError }}</p>
        <p v-for="err in serverErrors" :key="err" class="error">{{ err }}</p>
        <p v-if="listState.status === 'loading'" class="muted">Loading…</p>
        <p v-else-if="listState.status === 'error'" class="error">{{ listState.error }}</p>
        <p v-else-if="listState.status === 'ready' && !entries.length" class="muted">
          Nothing here.
        </p>
        <ul v-if="listState.status === 'ready' && entries.length" class="entries">
          <li v-for="entry in entries" :key="entry.mask" class="entry">
            <div class="entry-text">
              <code class="mask">{{ entry.mask }}</code>
              <span v-if="entryMeta(entry)" class="muted">{{ entryMeta(entry) }}</span>
            </div>
            <button
              v-if="canEditModes"
              type="button"
              class="link remove"
              :title="`Remove ${entry.mask}`"
              :aria-label="`Remove ${entry.mask}`"
              @click="removeEntry(entry.mask)"
            >
              <XIcon />
            </button>
          </li>
        </ul>
      </div>
      <footer class="modal-footer">
        <span class="spacer"></span>
        <button
          type="button"
          class="btn-secondary"
          :disabled="listState.status === 'loading'"
          @click="loadList(activeTab)"
        >
          Refresh
        </button>
        <button type="button" class="btn-secondary" @click="$emit('close')">Close</button>
      </footer>
    </div>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch, onMounted } from 'vue';
import AppModal from '../AppModal.vue';
import TabStrip from '../TabStrip.vue';
import LinkedText from '../messages/LinkedText.vue';
import ChannelModeRow from '../ChannelModeRow.vue';
import { useBuffersStore } from '../../stores/buffers.js';
import { useNetworksStore } from '../../stores/networks.js';
import { onIrcEvent, onSocketOpen, socketSendWithAck } from '../../composables/useSocket.js';
import { blockImeEnter } from '../../composables/useImeSafeInput.js';
import { sameNameLoose } from '../../utils/foldName.js';
import { userDate, userDateTime } from '../../utils/userClock.js';
import {
  LIST_NAMES,
  liveRow,
  modeChanges,
  modeRows,
  topicBytes,
  type DraftRow,
  type LiveModes,
  type ModeRow,
} from '../../utils/channelModeForm.js';
import { patchModeList, type ListEntry, type ModeRowLike } from '../../utils/modeListPatch.js';
import { hasRankAtLeast } from '../../../../shared/channelModes.js';
import type { OutgoingModeChange } from '../../../../shared/channelModes.js';
import { XIcon } from '@lucide/vue';

const props = defineProps<{ networkId: number; target: string }>();
defineEmits<{ close: [] }>();

const buffers = useBuffersStore();
const networks = useNetworksStore();

// Must outlast the server's 30 s reply timeout.
const LIST_ACK_TIMEOUT_MS = 35_000;

const buffer = computed(() => buffers.findByTarget(props.networkId, props.target));
// A channel never activated may not hold its member list yet (#1292); an empty
// one would read as "not an op".
onMounted(() => buffers.ensureMembers(props.networkId, props.target));
const spec = computed(() => networks.states[props.networkId]?.modeSpec ?? null);

// Live `mode` and `error` rows off the socket, not buffer.messages: a detached
// buffer drops live rows.
const modeRowsSeen = ref<ModeRowLike[]>([]);
const errorsSeen = ref<{ text: string; at: number }[]>([]);
const stopListening = onIrcEvent((event) => {
  if (event.networkId !== props.networkId) return;
  if (!sameNameLoose(props.networkId, String(event.target ?? ''), props.target)) return;
  if (event.type === 'mode') modeRowsSeen.value.push(event as ModeRowLike);
  else if (event.type === 'error') {
    errorsSeen.value.push({ text: String(event.text ?? ''), at: Date.now() });
  }
});
onBeforeUnmount(stopListening);

const selfModes = computed<string[]>(() => {
  const nick = networks.states[props.networkId]?.nick;
  const me = nick
    ? buffer.value?.members.find((m) => sameNameLoose(props.networkId, m.nick, nick))
    : undefined;
  return me?.modes ?? [];
});
const prefix = computed(() => networks.prefixFor(props.networkId));
// A parted channel's modes are last-known, and a TOPIC or MODE from outside
// draws a 442. No buffer (closed from another device) counts as parted.
const joined = computed(() => !!buffer.value && buffer.value.joined !== false);
const canEditModes = computed(
  () => joined.value && hasRankAtLeast(selfModes.value, prefix.value, 'o'),
);
const canSetTopic = computed(
  () =>
    joined.value &&
    (!(buffer.value?.modes ?? '').includes('t') ||
      hasRankAtLeast(selfModes.value, prefix.value, 'h')),
);

const tabs = computed(() => [
  { id: 'settings', label: 'Settings' },
  ...Object.keys(LIST_NAMES)
    .filter((letter) => spec.value?.list.includes(letter))
    .map((letter) => ({ id: letter, label: LIST_NAMES[letter] })),
]);
const activeTab = ref('settings');
const activeList = computed(() => tabs.value.find((t) => t.id === activeTab.value));

const topic = computed(() => buffer.value?.topic ?? '');
// Null until the user types.
const topicDraft = ref<string | null>(null);
const topicShown = computed(() => topicDraft.value ?? topic.value);
function onTopicInput(event: Event) {
  topicDraft.value = (event.target as HTMLTextAreaElement).value;
}
// A topic is one line on the wire; a pasted newline becomes a space.
const topicToSend = computed(() => topicShown.value.replace(/[\r\n]+/g, ' '));
const topicChanged = computed(() => topicDraft.value !== null && topicToSend.value !== topic.value);
const topicLen = computed(() => spec.value?.topicLen ?? null);
const topicSize = computed(() => topicBytes(topicToSend.value));
const topicOver = computed(() => topicLen.value != null && topicSize.value > topicLen.value);
const topicCounter = computed(() =>
  canSetTopic.value && topicLen.value != null ? `${topicSize.value} / ${topicLen.value}` : '',
);
const topicMeta = computed(() => {
  const by = buffer.value?.topicSetBy;
  const at = buffer.value?.topicSetAt;
  if (!topic.value || (!by && !at)) return '';
  return [by ? `Set by ${by}` : 'Set', at ? userDateTime(at) : ''].filter(Boolean).join(' · ');
});
const createdLabel = computed(() =>
  buffer.value?.createdAt ? `Created ${userDate(buffer.value.createdAt)}` : '',
);

const rows = computed(() => (spec.value ? modeRows(spec.value) : []));
const visibleRows = computed(() =>
  canEditModes.value ? rows.value : rows.value.filter((r) => shown(r.letter).on),
);
const namedRows = computed(() => visibleRows.value.filter((r) => r.name));
const otherRows = computed(() => visibleRows.value.filter((r) => !r.name));
const otherParams = computed(() => otherRows.value.filter((r) => r.kind !== 'flag'));
const otherFlags = computed(() => otherRows.value.filter((r) => r.kind === 'flag'));
const otherSetLetters = computed(() =>
  otherRows.value
    .filter((r) => shown(r.letter).on)
    .map((r) => r.letter)
    .join(''),
);
// The server never puts the key in channel state. null: a -k was seen, so the
// config's key must not come back. undefined: no ±k seen. `*` is a mask, not a key.
function lastKeyChange(seenRows: readonly ModeRowLike[]): string | null | undefined {
  for (let i = seenRows.length - 1; i >= 0; i--) {
    const changes = seenRows[i].modes ?? [];
    for (let j = changes.length - 1; j >= 0; j--) {
      const change = changes[j];
      if (change.mode === '-k') return null;
      if (change.mode === '+k' && change.param && change.param !== '*') return change.param;
    }
  }
  return undefined;
}
// buffers.key tracks every live ±k, but the page's copy dates from load, so a
// keyed channel refetches on open.
const configKey = computed(() => {
  const network = networks.networks.find((n) => n.id === props.networkId);
  const channels = (network?.channels ?? []) as { name: string; key?: string | null }[];
  return channels.find((c) => sameNameLoose(props.networkId, c.name, props.target))?.key ?? null;
});
const storedKey = computed(() => {
  const fromLive = lastKeyChange(modeRowsSeen.value);
  return fromLive !== undefined ? fromLive : configKey.value;
});
if ((buffer.value?.modes ?? '').includes('k')) void networks.fetchAll().catch(() => {});
const keyRevealed = ref(false);
const live = computed<LiveModes>(() => {
  const modes = buffer.value?.modes ?? '';
  return {
    modes,
    params: {
      ...buffer.value?.modeParams,
      // Only while the channel has a key: re-ticking +k must start empty, not
      // re-send an old one.
      ...(storedKey.value && modes.includes('k') ? { k: storedKey.value } : {}),
    },
  };
});
// Only the rows the user touched; the rest read live.
const draft = reactive<Record<string, DraftRow>>({});
function shown(letter: string): DraftRow {
  return draft[letter] ?? liveRow(live.value, letter);
}
function setOn(letter: string, on: boolean) {
  draft[letter] = { on, value: shown(letter).value };
}
function setValue(letter: string, value: string) {
  draft[letter] = { on: shown(letter).on, value };
}

function rowBinding(row: ModeRow) {
  return {
    row,
    state: shown(row.letter),
    disabled: !canEditModes.value,
    revealed: keyRevealed.value,
    canReveal: !!storedKey.value && live.value.modes.includes('k'),
    onToggle: (on: boolean) => setOn(row.letter, on),
    onValue: (value: string) => setValue(row.letter, value),
    onReveal: () => (keyRevealed.value = !keyRevealed.value),
  };
}

const pending = computed(() =>
  spec.value ? modeChanges(spec.value, live.value, draft) : { changes: [] },
);

// An edit is not cleared on Save: the ACK only means the line went out. It clears
// when live state matches it, or when a saved row's live state moves at all (a
// server may normalize: `+l 050` echoes as 50). A newer edit than the one sent stays.
const savedFrom = new Map<string, { live: string; sent: string }>();
const rowKey = (row: DraftRow) => `${row.on}:${row.value}`;
watch(live, (now) => {
  for (const [letter, want] of Object.entries(draft)) {
    const was = liveRow(now, letter);
    const matches = want.on === was.on && (!want.on || want.value.trim() === was.value);
    const saved = savedFrom.get(letter);
    const moved = !!saved && saved.live !== rowKey(was);
    if (moved) savedFrom.delete(letter);
    if (matches || (moved && saved.sent === rowKey(want))) delete draft[letter];
  }
});
let topicSaved: { live: string; sent: string } | null = null;
watch(topic, (now) => {
  if (topicDraft.value === null) return;
  const moved = topicSaved !== null && now !== topicSaved.live;
  if (topicToSend.value === now || (moved && topicToSend.value === topicSaved!.sent)) {
    topicDraft.value = null;
  }
  if (moved) topicSaved = null;
});
const dirty = computed(
  () => topicChanged.value || 'error' in pending.value || pending.value.changes.length > 0,
);

const saving = ref(false);
const saveError = ref('');
// MODE changes aren't correlated server-side, so the channel's error rows (#434:
// 482, 467, 478) arriving soon after a change, on the tab that sent it, are its answer.
const ERROR_WINDOW_MS = 10_000;
const armed = ref<{ from: number; at: number; tab: string } | null>(null);
const serverErrors = computed(() => {
  const a = armed.value;
  if (!a || a.tab !== activeTab.value) return [];
  return errorsSeen.value
    .slice(a.from)
    .filter((e) => e.at - a.at < ERROR_WINDOW_MS)
    .map((e) => e.text);
});
function armServerErrors() {
  armed.value = { from: errorsSeen.value.length, at: Date.now(), tab: activeTab.value };
}

async function save() {
  if (!dirty.value || saving.value) return;
  saveError.value = '';
  if ('error' in pending.value) {
    saveError.value = pending.value.error;
    return;
  }
  if (topicChanged.value && topicOver.value) {
    saveError.value = `The topic is over the network's ${topicLen.value}-byte limit.`;
    return;
  }
  // Decided before any await: the fields stay editable while an ACK is out.
  const topicToSave = topicChanged.value ? topicToSend.value : null;
  const changes = pending.value.changes;
  if (topicToSave !== null) topicSaved = { live: topic.value, sent: topicToSave };
  for (const change of changes) {
    savedFrom.set(change.letter, {
      live: rowKey(liveRow(live.value, change.letter)),
      sent: rowKey(draft[change.letter] ?? liveRow(live.value, change.letter)),
    });
  }
  armServerErrors();
  saving.value = true;
  try {
    if (topicToSave !== null) {
      // A raw TOPIC to a disconnected network is dropped silently; set-topic reports it.
      const result = await ack({
        type: 'set-topic',
        networkId: props.networkId,
        channel: props.target,
        topic: topicToSave,
      });
      if (result) {
        saveError.value = result;
        return;
      }
    }
    if (changes.length) {
      const result = await sendChanges(changes);
      if (result) saveError.value = result;
    }
  } finally {
    saving.value = false;
  }
}

// Resolves to an error message, or '' when it went out.
async function ack(payload: Record<string, unknown>): Promise<string> {
  const pendingAck = socketSendWithAck(payload);
  if (!pendingAck) return 'Not connected.';
  const result = await pendingAck;
  if (result.ok) return '';
  return result.error === 'not-connected' ? 'Not connected.' : `Couldn't save (${result.error}).`;
}

function sendChanges(changes: OutgoingModeChange[]): Promise<string> {
  return ack({
    type: 'set-channel-modes',
    networkId: props.networkId,
    channel: props.target,
    changes,
  });
}

interface ListState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  entries: ListEntry[];
  error: string;
  // Index into modeRowsSeen; later rows patch the fetched list.
  fromRow: number;
}
const lists = reactive<Record<string, ListState>>({});
const listState = computed<ListState>(
  () => lists[activeTab.value] ?? { status: 'idle', entries: [], error: '', fromRow: 0 },
);
const entries = computed(() => {
  const state = listState.value;
  return patchModeList(state.entries, modeRowsSeen.value.slice(state.fromRow), activeTab.value);
});

function listError(data: { error?: string; numeric?: string; text?: string } | undefined) {
  if (data?.error === 'refused') {
    return data.numeric === '482'
      ? 'Only channel operators can see this list.'
      : `The server refused: ${data.text || data.numeric}`;
  }
  if (data?.error === 'not-connected') return 'Not connected.';
  return "The server didn't answer.";
}

// A counter, not the state object: `lists` is reactive, so what reads back is a
// proxy, never === the object that went in.
const listLoads: Record<string, number> = {};
async function loadList(letter: string) {
  if (!LIST_NAMES[letter]) return;
  const load = (listLoads[letter] ?? 0) + 1;
  listLoads[letter] = load;
  const state: ListState = {
    status: 'loading',
    entries: [],
    error: '',
    fromRow: modeRowsSeen.value.length,
  };
  lists[letter] = state;
  const pendingAck = socketSendWithAck(
    { type: 'get-mode-list', networkId: props.networkId, channel: props.target, letter },
    { timeoutMs: LIST_ACK_TIMEOUT_MS },
  );
  const result = pendingAck ? await pendingAck : { ok: false, error: 'not-connected' };
  // A newer load owns the tab.
  if (listLoads[letter] !== load) return;
  const data = (
    result as { data?: { entries?: ListEntry[]; error?: string; numeric?: string; text?: string } }
  ).data;
  if (result.ok && data?.entries) {
    lists[letter] = { ...state, status: 'ready', entries: data.entries };
  } else {
    lists[letter] = { ...state, status: 'error', error: listError(data ?? result) };
  }
}

// A reconnect's gap arrives as backlog, not live rows, so a list fetched before
// the drop can't be patched: refetch the open one, drop the rest.
const stopReopen = onSocketOpen(() => {
  for (const letter of Object.keys(lists)) {
    if (letter === activeTab.value) void loadList(letter);
    else delete lists[letter];
  }
});
onBeforeUnmount(stopReopen);

watch(activeTab, (tab) => {
  if (tab !== 'settings' && !lists[tab]) void loadList(tab);
});

const newMask = ref('');
function onMaskInput(event: Event) {
  newMask.value = (event.target as HTMLInputElement).value;
}
const listActionErrors = reactive<Record<string, string>>({});
const listActionError = computed(() => listActionErrors[activeTab.value] ?? '');
// A double click must not send the ban twice.
const listBusy = ref(false);
// No refetch after a change: the MODE echo patches the list (modeListPatch.ts).
async function listChange(sign: '+' | '-', mask: string): Promise<boolean> {
  if (listBusy.value) return false;
  const letter = activeTab.value;
  listBusy.value = true;
  armServerErrors();
  try {
    listActionErrors[letter] = await sendChanges([{ sign, letter, param: mask }]);
    return !listActionErrors[letter];
  } finally {
    listBusy.value = false;
  }
}
async function addEntry() {
  const mask = newMask.value.trim();
  if (mask && (await listChange('+', mask))) newMask.value = '';
}
function removeEntry(mask: string) {
  void listChange('-', mask);
}

function entryMeta(entry: ListEntry): string {
  return [entry.setBy ? `by ${entry.setBy}` : '', entry.setAt ? userDateTime(entry.setAt) : '']
    .filter(Boolean)
    .join(' · ');
}
</script>

<style scoped>
.list-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.body {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-bottom: var(--space-7);
}
.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.label-text {
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
textarea {
  resize: vertical;
  background: var(--bg-soft);
  padding: var(--space-3) var(--space-4);
}
.topic-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.55;
}
.meta {
  display: flex;
  justify-content: space-between;
  gap: var(--space-4);
  margin: 0;
  color: var(--fg-muted);
}
.meta .over {
  color: var(--bad);
}
.meta span:last-child {
  white-space: nowrap;
}
.muted {
  margin: 0;
  color: var(--fg-muted);
}
.error {
  margin: 0;
  color: var(--bad);
}
.modes,
.entries {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.mode-row {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  min-height: 2em;
}
.toggle {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex: 1;
  min-width: 0;
  cursor: pointer;
}
.toggle input {
  accent-color: var(--accent);
}
.modes.bare {
  flex-direction: row;
  flex-wrap: wrap;
  gap: var(--space-3) var(--space-6);
}
.divider {
  height: 1px;
  width: 100%;
  border: 0;
  margin: 0;
  background: var(--border);
}
.other summary {
  cursor: pointer;
  color: var(--fg-muted);
  padding: var(--space-2) 0;
}
.other summary:hover {
  color: var(--fg);
}
.other[open] summary {
  margin-bottom: var(--space-3);
}
.tag {
  color: var(--fg-muted);
  margin-left: var(--space-3);
}
code {
  background: var(--bg-soft);
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
}
.add {
  display: flex;
  gap: var(--space-3);
}
.add input {
  flex: 1;
  min-width: 0;
  background: var(--bg-soft);
  padding: var(--space-3) var(--space-4);
}
.entry {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--border);
}
.entry-text {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  flex: 1;
  min-width: 0;
}
.mask {
  align-self: flex-start;
  word-break: break-all;
}
.link {
  background: none;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  padding: 0 var(--space-2);
}
.link:hover {
  color: var(--accent);
}
</style>
