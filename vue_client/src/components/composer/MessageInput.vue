<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <form
    ref="formEl"
    class="input"
    :class="{ 'drag-over': dragOver }"
    @dragover.prevent="onDragOver"
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
  >
    <span class="prompt"
      ><template v-if="!isMobile"
        >{{ promptLabelNoModes }}<span v-if="promptModes" class="modes">{{ promptModes }}</span
        ><span v-if="awayLabel" class="away">&nbsp;{{ awayLabel }}</span>&nbsp;</template
      ><span
        v-if="hasHistory"
        ref="promptBtnEl"
        role="button"
        class="prompt-recall"
        title="recall a previous input"
        @mousedown.prevent
        @click="toggleHistory"
        >&gt;</span
      ><template v-else>&gt;</template></span
    >
    <!-- `:value` + `@input` rather than `v-model`, which stalls during an IME
         composition; compositionend/change are backstops for the same handler. -->
    <textarea
      ref="inputEl"
      rows="1"
      :value="text"
      :placeholder="placeholder"
      aria-label="Message"
      :disabled="(!active && !isSystemBuffer) || isPaused"
      :spellcheck="systemFeatures.spellcheck"
      :autocorrect="systemFeatures.autocorrect"
      :autocapitalize="systemFeatures.autocapitalize"
      @keydown="onKeydown"
      @keyup="refreshUsage"
      @click="refreshUsage"
      @input="syncModelFromDom"
      @compositionstart="onCompositionStart"
      @compositionend="onCompositionEnd"
      @change="syncModelFromDom"
      @paste="onPaste"
      @blur="onBlur"
    ></textarea>
    <button
      type="button"
      class="send-btn"
      :disabled="!canCompose || !hasComposerContent"
      title="send message"
      @mousedown.prevent
      @click="submit"
    >
      <CircleArrowUpIcon />
    </button>
    <!-- Must list every type the upload route takes: macOS greys out non-matching
         files, with no "All Files" escape. -->
    <input
      ref="fileInputEl"
      type="file"
      :accept="ACCEPTED_FILE_TYPES"
      class="file-hidden"
      @change="onFileSelected"
    />
    <!-- A second input rather than toggling `capture` on the one above: the attribute
         is read when the picker opens, so flipping it per tap would race the click. -->
    <input
      ref="cameraInputEl"
      type="file"
      :accept="CAMERA_CAPTURE_TYPES"
      capture="environment"
      class="file-hidden"
      @change="onFileSelected"
    />
    <input
      ref="themeImportInputEl"
      type="file"
      accept=".json,application/json"
      class="file-hidden"
      @change="onThemeImportFile"
    />
    <!-- The nick / emoji strips and the mIRC colour picker render inside StatusBar
         (see useComposerOverlay); only the form-anchored popovers live here. -->
    <NickPicker
      ref="nickPickerEl"
      :open="pickerOpen"
      :query="pickerQuery"
      :buffer="buffer"
      :self-nick="ownNick"
      :anchor="formEl"
      :hint="usage"
      @select="onPickerSelect"
      @close="onPickerDismissed(closePicker)"
    />
    <!-- No compact-strip variant for channels (#154). -->
    <ChannelPicker
      ref="channelPickerEl"
      :open="channelPickerOpen"
      :query="channelPickerQuery"
      :network-id="active?.networkId ?? null"
      :anchor="formEl"
      :hint="usage"
      @select="onChannelPickerSelect"
      @close="onPickerDismissed(closeChannelPicker)"
    />
    <!-- Slash-command completion (#533). Also carries the usage line when no other
         picker is up (#1369): open on `usageAlone`, with no rows. -->
    <CommandPicker
      ref="commandPickerEl"
      :open="commandPickerOpen || usageAlone"
      :rows="commandPickerRows"
      :anchor="formEl"
      :hint="usage"
      @select="onCommandPickerSelect"
      @close="onPickerDismissed(closeCommandPicker)"
    />
    <!-- The pointer path to history on mobile, where Up-arrow is unreachable (#204).
         `toggle-el` is the prompt button so its own taps don't double-dismiss. -->
    <HistoryPicker
      ref="historyPickerEl"
      :open="historyPickerOpen"
      :entries="historyEntries"
      :anchor="formEl"
      :toggle-el="promptBtnEl"
      @select="onHistorySelect"
      @close="closeHistoryPicker"
    />
    <!-- Desktop `:shortcode:` panel (#348); mobile uses the StatusBar strip. -->
    <EmojiPicker
      ref="emojiPickerEl"
      :open="emojiPickerOpen"
      :query="emojiPickerQuery"
      :anchor="formEl"
      :hint="usage"
      @select="onEmojiSelect"
      @close="onPickerDismissed(closeEmojiPicker)"
    />
    <Teleport to="body">
      <LongMessageUploadModal
        v-if="longMessageModalOpen"
        :content="longMessageContent"
        :chunks="longMessageChunks"
        :multiline="longMessageMultiline"
        :uploading="longMessageUploading"
        @confirm="onLongMessageConfirm"
        @cancel="onLongMessageCancel"
      />
    </Teleport>
  </form>
</template>

<script setup lang="ts">
import { ref, shallowRef, computed, watch, onBeforeUnmount, onMounted, nextTick } from 'vue';
import { useNetworksStore, type Network } from '../../stores/networks.js';
import { SYSTEM_KEY } from '../../lib/virtualBuffers.js';
import {
  completionContext,
  candidatesFor,
  usageHint,
  isComplete,
  type Candidate,
  type CompletionContext,
  type LiveKind,
  type UsageHint,
} from '../../lib/commands/completion.js';
import { formatSettingValue, scopeFlag } from '../../lib/commands/settings.js';
import { withoutFishKey } from '../../lib/commands/fish.js';
import { useNickMetadataStore } from '../../stores/nickMetadata.js';
import { useAvatarSetsStore } from '../../stores/avatarSets.js';
import { useThemesStore } from '../../stores/themes.js';
import {
  THEME_FILE_MAX_BYTES,
  droppedSettingsNote,
  themeNameFromFileName,
} from '../../../../shared/themeFile.js';
import { REGISTRY } from '../../utils/settingsRegistry.js';
import type { SettingOption } from '../../../../shared/settingsRegistry.js';
import { useConfigStore } from '../../stores/config.js';
import { idFor, keyFor, useBuffersStore } from '../../stores/buffers.js';
import { useReactionsStore } from '../../stores/reactions.js';
import { useRedactionsStore } from '../../stores/redactions.js';
import { useRepliesStore } from '../../stores/replies.js';
import type { PendingReply } from '../../stores/replies.js';
import {
  NOT_NICK_CHAR,
  quoteLineFor,
  splitQuoteBlock,
  type QuoteSource,
} from '../../utils/replyText.js';
import { useRecentBuffersStore } from '../../stores/recentBuffers.js';
import { useAuthStore } from '../../stores/auth.js';
import { useInputHistoryStore } from '../../stores/inputHistory.js';
import { useDraftStore } from '../../stores/drafts.js';
import { scopeOf, useSettingsStore } from '../../stores/settings.js';
import { useUploadsStore, onInsertUrl } from '../../stores/uploads.js';
import { useAccountLimits } from '../../composables/useAccountLimits.js';
import { useDccStore } from '../../stores/dcc.js';
import { useToastsStore } from '../../stores/toasts.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useRelayBotsStore } from '../../stores/relayBots.js';
import { useCategoriesStore } from '../../stores/categories.js';
import { useHighlightRulesStore } from '../../stores/highlightRules.js';
import { useAliasesStore } from '../../stores/aliases.js';
import { resolveAliases } from '../../../../shared/aliases.js';
import { isChannelTarget } from '../../../../shared/channels.js';
import { escapeRegex } from '../../../../shared/textMatch.js';
import {
  ACCEPTED_FILE_TYPES,
  CAMERA_CAPTURE_TYPES,
  isUploadableType,
  pastedUploadFile,
} from '../../utils/uploaders.js';
import { insertWithPadding } from '../../utils/insertAtCaret.js';
import { useChanlistStore } from '../../stores/chanlist.js';
import { socketSend, socketSendWithAck } from '../../composables/useSocket.js';
import { requestScrollToBottom } from '../../composables/useScrollState.js';
import { setComposingState } from '../../composables/useComposing.js';
import {
  chunkCountForSay,
  chunkCountForAction,
  byteLen,
  lineCountForSay,
  multilineMessageCount,
  splitGateFor,
  textBudgetFor,
  type MultilineLimits,
} from '../../utils/messageSplit.js';
import { shouldRepinOnSend } from '../../utils/sendScroll.js';
import {
  autoMarkupLevel,
  markupLiterals,
  outgoingMarkup,
  type MarkupLevel,
} from '../../../../shared/formatMarkup.js';
import { buildNickCandidates } from '../../utils/nickCompletion.js';
import { folderFor } from '../../utils/foldName.js';
import { formatShortcut } from '../../utils/formatShortcut.js';
import { useDisplayNames } from '../../composables/useDisplayNames.js';
import { buildChannelCandidates } from '../../utils/channelCompletion.js';
import {
  findActiveShortcode,
  findCompletedShortcode,
  loadEmoji,
} from '../../utils/emojiShortcodes.js';
import type { EmojiMatch } from '../../utils/emojiData.js';
import NickPicker from '../pickers/NickPicker.vue';
import ChannelPicker from '../pickers/ChannelPicker.vue';
import CommandPicker from '../pickers/CommandPicker.vue';
import HistoryPicker from '../pickers/HistoryPicker.vue';
import EmojiPicker from '../pickers/EmojiPicker.vue';
import LongMessageUploadModal from '../modals/LongMessageUploadModal.vue';
import { useSelfLabel } from '../../composables/useSelfLabel.js';
import { useViewport } from '../../composables/useViewport.js';
import {
  useComposerOverlay,
  setComposerOverlayHandlers,
  setNickStrip,
  setEmojiStrip,
  setColorPickerOpen,
  setUploadMenuOpen,
  setEmojiPanelOpen,
  moveEmojiActive,
  confirmEmojiActive,
  hasEmojiCandidates,
  moveNickActive,
  confirmNickActive,
  hasNickCandidates,
  type NickStripItem,
  type FormatStyle,
} from '../../composables/useComposerOverlay.js';
import { useNickColors } from '../../composables/useNickColors.js';
import type { Buffer } from '../../stores/buffers.js';
import { isImeKey } from '../../composables/useImeSafeInput.js';
import { CircleArrowUpIcon } from '@lucide/vue';
import {
  useSlashCommands,
  COMMANDS_SEEN_SETTING,
  type TakenReply,
} from '../../composables/useSlashCommands.js';

const networks = useNetworksStore();
const buffers = useBuffersStore();
const reactions = useReactionsStore();
const redactions = useRedactionsStore();
const recentBuffers = useRecentBuffersStore();
const auth = useAuthStore();
const inputHistory = useInputHistoryStore();
const drafts = useDraftStore();
// The IRCv3 reply being composed in each buffer (#993); the next chat line sent consumes it.
const replies = useRepliesStore();
const settings = useSettingsStore();
const config = useConfigStore();
const uploads = useUploadsStore();
const limits = useAccountLimits();
const dcc = useDccStore();
const toasts = useToastsStore();
const ignores = useIgnoresStore();
const relayBots = useRelayBotsStore();
const categories = useCategoriesStore();
const highlightRules = useHighlightRulesStore();
const aliases = useAliasesStore();
const chanlist = useChanlistStore();
const nickColors = useNickColors();
const nickMetadata = useNickMetadataStore();
const displayNames = useDisplayNames();

const inputEl = ref<HTMLTextAreaElement | null>(null);
const formEl = ref<HTMLElement | null>(null);
const fileInputEl = ref<HTMLInputElement | null>(null);
const cameraInputEl = ref<HTMLInputElement | null>(null);
const themeImportInputEl = ref<HTMLInputElement | null>(null);
// Where `/theme import` was typed, for the answer once a file is chosen.
let themeImportReply: ((msg: string) => void) | null = null;
const dragOver = ref(false);
const pickerOpen = ref(false);
const pickerQuery = ref('');
const nickPickerEl = ref<InstanceType<typeof NickPicker> | null>(null);
let pickerTokenStart = -1;
let pickerTokenEnd = -1;
const channelPickerOpen = ref(false);
const channelPickerQuery = ref('');
const channelPickerEl = ref<InstanceType<typeof ChannelPicker> | null>(null);
let channelPickerTokenStart = -1;
let channelPickerTokenEnd = -1;
const historyPickerOpen = ref(false);
const historyPickerEl = ref<InstanceType<typeof HistoryPicker> | null>(null);
const promptBtnEl = ref<HTMLElement | null>(null);
// The draft span a strip pick replaces; strip visibility lives in useComposerOverlay.
const overlay = useComposerOverlay();
let stripTokenStart = -1;
let stripTokenEnd = -1;
// The `:query` span in the draft that a pick or inline auto-convert replaces.
let emojiTokenStart = -1;
let emojiTokenEnd = -1;
// Desktop only (#348); the mobile strip keeps its state in useComposerOverlay.
const emojiPickerOpen = ref(false);
const emojiPickerQuery = ref('');
const emojiPickerEl = ref<InstanceType<typeof EmojiPicker> | null>(null);

// `commandCtx` is set while a command's grammar opened a completion UI (#533), the nick or
// channel picker included; it tells those two that Enter may mean "send".
const commandPickerEl = ref<InstanceType<typeof CommandPicker> | null>(null);
const commandPickerOpen = ref(false);
const commandPickerRows = shallowRef<readonly Candidate[]>([]);
// The usage line (#1369). `usageDismissedFor` is the verb it was dismissed on; it stays
// away until the line is a different command.
const usage = shallowRef<UsageHint | null>(null);
let usageDismissedFor: string | null = null;
let commandCtx: CompletionContext | null = null;
// The arrows moved the highlight since the token last changed, so Enter takes the row.
let commandNavigated = false;
// One empty list for the closed picker, so closing it again changes nothing.
const NO_ROWS: readonly Candidate[] = Object.freeze([]);

const active = computed(() => networks.activeBuffer);

// The system buffer (#355) has no network, so networks.activeBuffer is null for it and its
// input is a local ref rather than a server-synced draft.
const isSystemBuffer = computed(() => networks.activeKey === SYSTEM_KEY);
const systemText = ref('');

// Server-side per-buffer drafts. onInput runs from the setter, not a watch(text), so remote
// `draft-updated` echoes from other tabs don't fire typing notifications.
const text = computed({
  get() {
    if (isSystemBuffer.value) return systemText.value;
    const a = active.value;
    return a ? drafts.forBuffer(a.networkId, a.target) : '';
  },
  set(value) {
    if (isSystemBuffer.value) {
      systemText.value = value;
      // For command completion (#533); onInput does nothing else here.
      onInput();
      return;
    }
    const a = active.value;
    if (!a) return;
    drafts.setLocal(a.networkId, a.target, value);
    onInput();
  },
});
// Firefox doesn't support CSS `field-sizing: content` (#336), so browsers without it, and
// only those, get a JS measure-and-set fallback.
const supportsFieldSizing =
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('field-sizing', 'content');

if (!supportsFieldSizing) {
  const autosizeInput = (): void => {
    const el = inputEl.value;
    if (!el) return;
    // Synchronous, so the transient one-row state never paints.
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };
  // Also covers buffer switches, where the getter changes without the setter firing.
  watch(text, () => nextTick(autosizeInput));
  onMounted(() => nextTick(autosizeInput));
}

const buffer = computed(() => (networks.activeKey ? buffers.byKey(networks.activeKey) : null));
const historyEntries = computed(() => inputHistory.forBuffer(buffer.value?.id));
const hasHistory = computed(() => historyEntries.value.length > 0);
const ownNick = computed(() => {
  const a = active.value;
  if (!a) return '';
  return networks.states[a.networkId]?.nick || '';
});
const isServer = computed(() => active.value?.target?.startsWith(':server:'));
// Paused accounts are read-only; the server rejects their sends too.
const isPaused = computed(() => auth.isPaused);
const sendable = computed(() => !!active.value && !isServer.value && !isPaused.value);
// `sendable` gates network sends, which the system buffer never has; this gates the
// composer itself.
const canCompose = computed(() => sendable.value || (isSystemBuffer.value && !isPaused.value));
// Mirrors submit()'s `!raw.trim()` bail (#366).
const hasComposerContent = computed(() => text.value.trim().length > 0);
const commands = useSlashCommands({
  themeImportInputEl,
  nickColors,
  toastSendFailure,
  takeReply,
  giveBackReply,
  shrugBody,
  asked,
  setHistoryKeeps: (line) => {
    historyKeeps = line;
  },
  setThemeImportReply: (reply) => {
    themeImportReply = reply;
  },
});
const { handleCommand, localInfo, aliasContext, lookupSetting, settingExposed, takeCommandAcks } =
  commands;
// Shows until the account has run /commands on any device (#1494). Waits for settings to
// load so it doesn't flash on boot.
const commandsHint = computed(() =>
  settings.loaded && settings.effective(COMMANDS_SEEN_SETTING) !== true ? 'try /commands' : '',
);
const placeholder = computed(() => {
  if (isPaused.value) return 'Account paused — read only';
  if (isSystemBuffer.value) return commandsHint.value;
  const a = active.value;
  if (!a) return 'Select a buffer';
  // Mobile hides the prompt label, so the placeholder carries the self identity there;
  // the server buffer leads with the hint instead.
  if (isMobile.value && !(isServer.value && commandsHint.value)) {
    const self = promptLabelNoModes.value;
    return awayLabel.value ? `${self} ${awayLabel.value}` : self;
  }
  return commandsHint.value;
});
// autocapitalize follows autocorrect: Safari re-applies sentence capitalization whenever
// autocorrect is on, whatever autocapitalize says. The mobile-force setting applies at
// touch breakpoints regardless of the desktop preference.
const systemFeatures = computed(() => {
  const baseAutocorrect = settings.effective('input.autocorrect') !== false;
  const forceMobile =
    isMobile.value && settings.effective('input.autocorrect_force_mobile') === true;
  const autocorrectOn = baseAutocorrect || forceMobile;
  return {
    spellcheck: settings.effective('input.spellcheck') !== false,
    autocorrect: autocorrectOn ? 'on' : 'off',
    autocapitalize: autocorrectOn ? 'sentences' : 'off',
  };
});
// Nick and user-mode parens come separately so the prompt can colour them apart (#415).
const { promptLabelNoModes, promptModes, awayLabel } = useSelfLabel();
const { isMobile } = useViewport();

let typingState: string | null = null;
let lastActiveSentAt = 0;
let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
let typingTarget: { networkId: number; target: string } | null = null;

// Set when the split gate first rejects a Send; a second press on the same draft proceeds,
// and editing the text clears it.
let pendingSplitConfirm = false;

// Opens when a Send hits the flood gate: upload the body as a .txt, or cancel and Send
// again to override.
const longMessageModalOpen = ref(false);
const longMessageContent = ref('');
const longMessageChunks = ref(0);
// Whether the draft goes as draft/multiline batches rather than raw lines; flips the modal's
// wording (#381).
const longMessageMultiline = ref(false);
const longMessageUploading = ref(false);

// The /shrug payload (#532). The backslash is literal: formatting is IRC control codes, not
// markdown. Shared with the split estimator so it measures the bytes that go on the wire.
const SHRUG = '¯\\_(ツ)_/¯';
function shrugBody(text: string): string {
  const trimmed = text.trim();
  return trimmed ? `${trimmed} ${SHRUG}` : SHRUG;
}

/**
 * What a chat body comes to on the wire, for the split estimate and the flood gate (#652).
 * The server does the rewriting itself (#1610), with the same parser (shared/formatMarkup.ts).
 */
function chatBody(text: string, level: MarkupLevel = markupLevel.value): string {
  return outgoingMarkup(text, level, level === 'spoiler' ? [] : activeLiterals());
}
// A server that does not advertise `features.markup` ignores the field and would send
// `||secret||` in the clear, so for one of those the text is rewritten here.
// Opt-in per command, never folded into `ackedSend`/`sendOrToast`: `/ns` and `/cs` bodies are
// usually `identify <password>` and must not be rewritten.
function asked(
  text: string,
  level: MarkupLevel = markupLevel.value,
): { text: string; markup?: MarkupLevel } {
  return config.features.markup ? { text, markup: level } : { text: chatBody(text, level) };
}
// `||spoiler||` always, and typed formatting as input.auto_format says.
const markupLevel = computed(() => autoMarkupLevel(settings.effective('input.auto_format')));
// Nicks in the active buffer, which typed formatting leaves alone, as the server does.
function activeLiterals(): string[] {
  const at = active.value;
  const members = at ? buffers.findByTarget(at.networkId, at.target)?.members : undefined;
  return markupLiterals((members ?? []).map((m) => m.nick));
}

// The PRIVMSG body `raw` puts on the wire, for chunk counting; an empty body for
// commands that never reach the splitter. `target` is set where the command
// names its own (/msg). `expanded`: `raw` came from an alias and is not expanded again.
function bodyForSplit(
  raw: string,
  expanded = false,
): { body: string; isAction: boolean; target?: string } {
  if (!raw) return { body: '', isAction: false };
  // `//foo` is a literal `/foo` message. Plain and //-escaped messages get the
  // `||spoiler||` rewrite on send, so the post-rewrite bytes are counted.
  if (raw.startsWith('//')) return { body: chatBody(raw.slice(1)), isAction: false };
  if (raw[0] !== '/') return { body: chatBody(raw), isAction: false };
  // An alias (#276) can run several commands; the one that splits into the most
  // lines stands for it.
  if (!expanded && aliases.find(raw.split(/\s/, 1)[0])) {
    const at = active.value;
    const { lines } = resolveAliases(
      raw,
      aliases.aliases,
      aliasContext(at?.networkId ?? null, at?.target ?? ''),
    );
    // A /me that would split refuses the whole line.
    type Part = { body: string; isAction: boolean; target?: string };
    const weigh = (part: Part): number => {
      const bytes = lineBudget(part.target, part.isAction);
      if (!part.isAction) return chunkCountForSay(part.body, bytes);
      return chunkCountForAction(part.body, bytes) > 1 ? Infinity : 1;
    };
    const none: Part = { body: '', isAction: false };
    return lines
      .map((line): Part => bodyForSplit(line, true))
      .reduce((worst, next) => (weigh(next) > weigh(worst) ? next : worst), none);
  }
  const m = raw.match(/^\/(\w+)\s*(.*)$/s);
  if (!m) return { body: '', isAction: false };
  const cmd = m[1].toLowerCase();
  // Every branch counts post-rewrite bytes (the spoiler rewrite adds some) and reproduces its
  // command's whitespace handling: the count drives the flood gate, so bytes the send path
  // never sends could block a message that fits. /me is counted untrimmed: `\s*` eats the
  // leading run and the splitter never charges for a trailing one.
  if (cmd === 'me') return { body: chatBody(m[2]), isAction: true };
  if (cmd === 'shrug') return { body: chatBody(shrugBody(m[2])), isAction: false };
  // The send path trims the text.
  if (cmd === 'say') return { body: chatBody(m[2].trim()), isAction: false };
  // /format and /plain are /say with typed formatting forced on, and off.
  if (cmd === 'format' || cmd === 'f')
    return { body: chatBody(m[2].trim(), 'all'), isAction: false };
  if (cmd === 'plain') return { body: chatBody(m[2].trim(), 'spoiler'), isAction: false };
  if (cmd === 'msg' || cmd === 'query') {
    // Split and rejoin as the send path does, which collapses internal whitespace runs.
    // Not trimmed: the send path does not trim either, so `/msg bob hi ` sends `hi `.
    const words = m[2].split(/\s+/);
    return { body: chatBody(words.slice(1).join(' ')), isAction: false, target: words[0] };
  }
  return { body: '', isAction: false };
}

// The byte budget the server splits a line to `target` by (#1043).
function lineBudget(target: string | undefined, action: boolean): number {
  const nid = active.value?.networkId;
  const net = nid == null ? null : networks.states[nid];
  return textBudgetFor(net, target ?? active.value?.target ?? '', action);
}

// `typedLines` is 0 for a /me. When it equals `chunks`, every split is one the
// user typed, and the gate lets two of them go without asking (#1119).
function computeChunks(raw: string): { chunks: number; isAction: boolean; typedLines: number } {
  const { body, isAction, target } = bodyForSplit(raw);
  const bytes = lineBudget(target, isAction);
  const chunks = isAction ? chunkCountForAction(body, bytes) : chunkCountForSay(body, bytes);
  return { chunks, isAction, typedLines: isAction ? 0 : lineCountForSay(body) };
}

// `count` is the messages the channel sees. On the multiline path `wireChunks`
// still holds the raw PRIVMSG estimate and `typedLines` is 0. Shared by the
// StatusBar chip and the gate in submit().
interface SplitPlan {
  count: number;
  wireChunks: number;
  isAction: boolean;
  multiline: boolean;
  typedLines: number;
}

function splitPlan(raw: string): SplitPlan {
  const { chunks, isAction, typedLines } = computeChunks(raw);
  const batches = multilineCountFor(raw);
  if (batches > 0) {
    return { count: batches, wireChunks: chunks, isAction: false, multiline: true, typedLines: 0 };
  }
  return { count: chunks, wireChunks: chunks, isAction, multiline: false, typedLines };
}

// Null when the active network has no draft/multiline cap (#381).
function currentMultilineLimits(): MultilineLimits | null {
  const nid = active.value?.networkId;
  if (nid == null) return null;
  return networks.states[nid]?.multilineLimits ?? null;
}

// The draft/multiline messages `raw` becomes on this network; 0 when it is not a
// multiline send. Mirrors the server partition in ircManager.send (#381).
function multilineCountFor(raw: string): number {
  const { body, isAction, target } = bodyForSplit(raw);
  if (isAction || !body) return 0;
  return multilineMessageCount(body, currentMultilineLimits(), lineBudget(target, false));
}

// On a multiline network `chunks` is the batch count; otherwise the wire PRIVMSG estimate.
function publishComposing(raw: string): void {
  const { count, isAction, multiline, typedLines } = splitPlan(raw);
  setComposingState({ chunks: count, isAction, multiline, typedLines });
}

function sendTyping(networkId: number, target: string, state: string): void {
  const scope = { networkId, bufferId: idFor(networkId, target) };
  if (!settings.effectiveFor('chat.send_typing_notifications', scope)) return;
  socketSend({ type: 'typing', networkId, target, state });
}

function clearInactivityTimer(): void {
  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
    inactivityTimer = null;
  }
}

function endTypingTo(target: { networkId: number; target: string } | null | undefined): void {
  if (!target) return;
  if (
    typingState &&
    typingTarget &&
    typingTarget.target === target.target &&
    typingTarget.networkId === target.networkId
  ) {
    sendTyping(target.networkId, target.target, 'done');
  }
  typingState = null;
  typingTarget = null;
  clearInactivityTimer();
}

// Tab completion session, reset on any non-Tab keydown, blur, submit or buffer change.
interface CompletionState {
  prefix: string;
  tail: string;
  // What follows the pick. Stored so every Tab in a cycle inserts the same shape
  // as the first.
  suffix: string;
  matches: string[];
  index: number;
  // Caret after the last insertion. If it has moved since, the offsets are stale
  // and the session is not applied.
  caret: number;
}
let completion: CompletionState | null = null;
let cycling = false; // true while `text` is being rewritten programmatically

// `:value` + `@input`, not `v-model`: vModelText ignores input and skips writes during an
// IME composition, which on Android keyboards covers every word. Send is not gated on
// composition for the same reason (#623). The drafts store guards remote writes instead.

// `historyIndex` is null outside a recall walk. `historyDraft` holds the text
// typed before Up; Down past the newest restores it.
let historyIndex: number | null = null;
let historyDraft = '';
// The draft's reply when the walk began, restored with the text.
let historyDraftReply: PendingReply | null = null;

function resetHistoryNav() {
  historyIndex = null;
  historyDraft = '';
  historyDraftReply = null;
}

// A recalled line brings back its own reply, or none, replacing a pending one.
function recallEntry(index: number): void {
  const id = buffer.value?.id;
  setInputAndCaretEnd(inputHistory.forBuffer(id)[index]);
  setActiveReply(inputHistory.replyAt(id, index));
}

function setActiveReply(reply: PendingReply | null): void {
  const key = networks.activeKey;
  if (key) replies.set(key, reply);
}

function setInputAndCaretEnd(value: string): void {
  cycling = true;
  text.value = value;
  // `cycling` is held across the watcher microtask so onInput skips the
  // history-walk reset.
  queueMicrotask(() => {
    cycling = false;
    const el = inputEl.value;
    if (!el) return;
    const pos = text.value.length;
    el.setSelectionRange(pos, pos);
  });
}

// Called only after the native arrow move left the caret unchanged, so arrows
// move between rows first and reach history at the true top/bottom (#367).
function walkHistory(key: 'ArrowUp' | 'ArrowDown'): void {
  if (!active.value) return;
  const list = inputHistory.forBuffer(buffer.value?.id);
  if (!list.length) return;
  resetCompletion();
  closePicker();
  closeStrip();
  closeChannelPicker();

  if (key === 'ArrowUp') {
    if (historyIndex === null) {
      historyDraft = text.value;
      historyDraftReply = replies.forKey(networks.activeKey);
      historyIndex = list.length - 1;
    } else if (historyIndex > 0) {
      historyIndex -= 1;
    } else {
      return;
    }
    recallEntry(historyIndex);
    return;
  }

  if (historyIndex === null) return;
  if (historyIndex < list.length - 1) {
    historyIndex += 1;
    recallEntry(historyIndex);
  } else {
    const draft = historyDraft;
    const draftReply = historyDraftReply;
    resetHistoryNav();
    setInputAndCaretEnd(draft);
    setActiveReply(draftReply);
  }
}

function tokenAtCursor(
  value: string,
  cursor: number,
): { token: string; start: number; end: number } {
  let start = cursor;
  while (start > 0 && !/\s/.test(value[start - 1])) start--;
  let end = cursor;
  while (end < value.length && !/\s/.test(value[end])) end++;
  return { token: value.slice(start, end), start, end };
}

function isAtLineStart(before: string): boolean {
  return /(^|\n)\s*$/.test(before);
}

// The setting stores the mark alone; addressSuffix() adds the space. Trailing
// whitespace is dropped so `nick: ` or " " typed into the setting still works.
function addressPunct(): string {
  return String(settings.effective('input.completion.nick_suffix')).trimEnd();
}

// Read once when a session is seeded, so a setting change mid-cycle cannot
// change the insertion (#835).
function addressSuffix(): string {
  return `${addressPunct()} `;
}

// Whether `draft` already opens by addressing `nick`, so Reply is idempotent. Any
// punctuation run after the nick counts, since a synced draft can carry another
// client's form. The bare `nick ` form counts only when it is the configured one,
// or a draft opening with a word that is also a nick would swallow the Reply.
function isAddressedTo(draft: string, nick: string): boolean {
  return addressRegex(nick).test(draft);
}

// Undoes the address when a reply is cancelled (#993).
function stripAddress(draft: string, nick: string): string {
  return draft.replace(addressRegex(nick), '');
}

function addressRegex(nick: string): RegExp {
  const punct = addressPunct();
  const marks = punct ? `(?:${escapeRegex(punct)}|${NOT_NICK_CHAR}+)` : `${NOT_NICK_CHAR}*`;
  return new RegExp(`^${escapeRegex(nick)}${marks}\\s`, 'iu');
}

// Takes the active buffer's pending reply for a send. The caller gives it back
// (giveBackReply) when the send never left.

function takeReply(): TakenReply | null {
  const key = networks.activeKey;
  const reply = replies.forKey(key);
  if (!key || !reply) return null;
  replies.cancel(key);
  return { key, reply };
}

function giveBackReply(taken: TakenReply | null): void {
  // Unless another Reply has been started there since.
  if (taken && !replies.forKey(taken.key)) replies.start(taken.key, taken.reply);
}

// Drops the pending reply and the `nick: ` its Reply put in the draft (as halloy
// does); one the user typed stays.
function cancelReply(): void {
  const key = networks.activeKey;
  const reply = replies.forKey(key);
  if (!reply) return;
  replies.cancel(key);
  if (!reply.addressed) return;
  // The address sits under any quote lines (#1119).
  const { quotes, body } = splitQuoteBlock(text.value);
  const stripped = stripAddress(body, reply.nick);
  if (stripped !== body) setInputAndCaretEnd(quotes + stripped);
}

function buildNickMatches(buf: Buffer, networkId: number, prefix: string): string[] {
  const own = networks.states[networkId]?.nick || '';
  const isIgnored = (nick: string, userhost: string | null) =>
    ignores.isIgnored(networkId, nick, userhost ?? '');
  return buildNickCandidates(
    buf,
    own,
    prefix,
    isIgnored,
    (nick) => displayNames.plainDisplayNameFor(networkId, nick),
    folderFor(networkId),
  ).map((c) => c.nick);
}

function buildNickStripItems(buf: Buffer, networkId: number, prefix: string): NickStripItem[] {
  const own = networks.states[networkId]?.nick || '';
  const isIgnored = (nick: string, userhost: string | null) =>
    ignores.isIgnored(networkId, nick, userhost ?? '');
  return buildNickCandidates(
    buf,
    own,
    prefix,
    isIgnored,
    (nick) => displayNames.plainDisplayNameFor(networkId, nick),
    folderFor(networkId),
  )
    .slice(0, 30)
    .map((c) => ({ nick: c.nick, color: nickColors.color(c.nick, networkId) }));
}

// Same recency order as the ChannelPicker. The current buffer is rank 0, so
// `#`+Tab offers it first.
function buildChannelMatches(networkId: number, prefix: string): string[] {
  return buildChannelCandidates(buffers.forNetwork(networkId), prefix, (target) =>
    recentBuffers.rank(keyFor(networkId, target) ?? ''),
  );
}

function applyCompletion() {
  if (!completion || !completion.matches.length) return;
  const pick = completion.matches[completion.index];
  const suffix = completion.suffix;
  // Cycling suppresses onInput, so an open picker or strip would not close on its own.
  closePicker();
  closeStrip();
  closeChannelPicker();
  cycling = true;
  text.value = completion.prefix + pick + suffix + completion.tail;
  cycling = false;
  const caret = completion.prefix.length + pick.length + suffix.length;
  // Next tick, after the `:value` patch has propagated.
  queueMicrotask(() => {
    const el = inputEl.value;
    if (!el) return;
    el.setSelectionRange(caret, caret);
    if (completion) completion.caret = caret;
    // Cycling skips onInput, and the pick may have moved on to the next argument.
    refreshUsage();
  });
}

// Commits a pick from the `@` picker, `#` picker or nick strip as a Tab-completion
// session, so a repeat Tab keeps cycling. `matches` is the caller's full list,
// without the UI's display cap.
function commitCompletion(opts: {
  // The span of `text` the pick replaces, sigil included.
  start: number;
  end: number;
  pick: string;
  suffix: string;
  matches: string[];
}): void {
  const { start, end, pick, suffix, matches } = opts;
  const value = text.value;
  const found = matches.indexOf(pick);
  completion = {
    prefix: value.slice(0, start),
    tail: value.slice(end),
    suffix,
    // The pick can be missing from the rebuilt list (no network, a member parted):
    // it is inserted with nothing to cycle through.
    matches: found === -1 ? [pick] : matches,
    index: found === -1 ? 0 : found,
    caret: 0,
  };
  // A pointer-selected row leaves focus on the popover or strip, and
  // setSelectionRange needs the textarea focused.
  inputEl.value?.focus();
  applyCompletion();
}

function resetCompletion() {
  completion = null;
}

function onBlur() {
  resetCompletion();
  // Picking a chip keeps focus (mousedown.prevent), so this never races a selection.
  closeEmojiStrip();
  closeEmojiPicker();
  // Blur ends any IME composition; the drafts composition guard is released
  // before flushing.
  drafts.endComposition();
  // Flushed now instead of on the debounce, to cover a tab or app switch.
  if (active.value) drafts.flushBuffer(active.value.networkId, active.value.target);
}

// mIRC formatting control bytes, sent verbatim on the wire. Each counts as one
// byte in the split estimate.
const FMT_STYLE: Record<FormatStyle, string> = {
  bold: '\x02',
  italic: '\x1D',
  underline: '\x1F',
  strike: '\x1E',
  monospace: '\x11',
  reverse: '\x16',
};
const FMT_COLOR = '\x03';
const FMT_RESET = '\x0F';

// Wraps the selection, or with none inserts `opening` alone (mIRC: a bare toggle
// code flips state for what follows). The cycling guard keeps onInput from
// resetting history nav or sending a typing notification.
function wrapOrInsertFormatting(opening: string, closing: string, refocus = true): void {
  const el = inputEl.value;
  if (!el) return;
  const value = text.value;
  const start = el.selectionStart ?? value.length;
  const end = el.selectionEnd ?? value.length;
  const selected = value.slice(start, end);
  const tail = selected ? closing : '';
  cycling = true;
  text.value = value.slice(0, start) + opening + selected + tail + value.slice(end);
  cycling = false;
  // A wrapped selection is re-selected so further styles can be stacked.
  queueMicrotask(() => {
    const e2 = inputEl.value;
    if (!e2) return;
    if (refocus) e2.focus();
    if (selected) {
      const s = start + opening.length;
      e2.setSelectionRange(s, s + selected.length);
    } else {
      const c = start + opening.length;
      e2.setSelectionRange(c, c);
    }
  });
}

function closeColorPicker() {
  setColorPickerOpen(false);
}

function closeEmojiPanel() {
  setEmojiPanelOpen(false);
}

// Escape in the panel's search field: back to the draft, caret where it was.
function dismissEmojiPanel() {
  closeEmojiPanel();
  inputEl.value?.focus();
}

// A pick from the emoji panel (#1751) goes in at the caret, over any selection.
// The textarea keeps its caret while the panel's search field has the focus.
function onInsertEmoji(emoji: string): void {
  const el = inputEl.value;
  const value = text.value;
  const start = el?.selectionStart ?? value.length;
  const end = el?.selectionEnd ?? value.length;
  cycling = true;
  text.value = value.slice(0, start) + emoji + value.slice(end);
  cycling = false;
  // `cycling` skips what onInput does for a typed edit: a history walk or a
  // Tab cycle must not put the old draft back over this one, and a suggester
  // open on the old text is stale.
  resetCompletion();
  resetHistoryNav();
  closePicker();
  closeStrip();
  closeChannelPicker();
  closeEmojiStrip();
  closeEmojiPicker();
  // A pick made from the search field keeps the focus there for the next one.
  const held = document.activeElement?.closest('.emoji-panel') ? document.activeElement : null;
  queueMicrotask(() => {
    const e2 = inputEl.value;
    if (!e2) return;
    if (!held) e2.focus();
    e2.setSelectionRange(start + emoji.length, start + emoji.length);
    // WebKit has focused a field on setSelectionRange; put the focus back.
    if (held instanceof HTMLElement && document.activeElement !== held) held.focus();
  });
}

// Every style is a toggle code: the same byte opens and closes the run. The
// picker stays open, since another style or a colour usually follows.
function onApplyStyle(style: FormatStyle): void {
  const code = FMT_STYLE[style];
  // A style button pressed from the keyboard keeps the focus: the picker is still
  // open, and from the textarea the next Enter would send the message. Mouse and
  // touch presses never take the focus (mousedown.prevent).
  const inPicker = !!document.activeElement?.closest('.mirc-picker');
  wrapOrInsertFormatting(code, code, !inPicker);
}

function onApplyColor(fg: string | null, bg: string | null): void {
  // `fg`/`bg` are 2-digit codes ("00".."15"); either may be null. A
  // background-only pick emits foreground 99 (mIRC "default").
  let opening: string;
  if (fg && bg) opening = `${FMT_COLOR}${fg},${bg}`;
  else if (fg) opening = FMT_COLOR + fg;
  else opening = `${FMT_COLOR}99,${bg}`;
  wrapOrInsertFormatting(opening, FMT_COLOR);
  closeColorPicker();
}

function onPickReset() {
  // \x0F resets every active toggle, so it is inserted alone, with no closing pair.
  wrapOrInsertFormatting(FMT_RESET, '');
  closeColorPicker();
}

// The logical line is the run of text between newlines around `pos` (#234).
function logicalLineStart(value: string, pos: number): number {
  // lastIndexOf with fromIndex -1 (pos === 0) returns -1, so this lands on 0.
  return value.lastIndexOf('\n', pos - 1) + 1;
}
function logicalLineEnd(value: string, pos: number): number {
  const nl = value.indexOf('\n', pos);
  return nl === -1 ? value.length : nl;
}

// Gates the Cmd+←/→ caret keys to macOS, leaving Super/Win+Arrow alone
// elsewhere. Same detection as KeyboardHelpModal.vue.
const isMac =
  typeof navigator !== 'undefined' &&
  /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');

function onKeydown(e: KeyboardEvent): void {
  // During an IME composition every key belongs to the IME. isImeKey also covers
  // keyCode 229, for Safari's confirm-Enter arriving after compositionend; the
  // other live-model fields share it (#622). Tab still preventDefaults, or focus
  // would walk onto Send; on Firefox/Gboard Android a composition is open for
  // every word.
  if (isImeKey(e)) {
    if (e.key === 'Tab') e.preventDefault();
    return;
  }
  // preventDefault keeps the browser from taking Cmd+B; stopPropagation hides the
  // key from the global handler in useKeyboardShortcuts.
  const shortcutStyle = formatShortcut(e, isMac);
  if (shortcutStyle) {
    e.preventDefault();
    e.stopPropagation();
    if (!sendable.value) return;
    onApplyStyle(shortcutStyle);
    return;
  }
  if (e.key === 'Escape' && overlay.colorPickerOpen) {
    e.preventDefault();
    closeColorPicker();
    return;
  }
  if (e.key === 'Escape' && overlay.emojiPanelOpen) {
    e.preventDefault();
    closeEmojiPanel();
    return;
  }
  // The desktop @-nick picker owns arrows, Tab and Enter ahead of the history,
  // Tab-completion and submit handlers below. `@` is an explicit prefix, so Enter
  // accepts (#221). Escape is left to NickPicker's own document listener.
  if (pickerOpen.value && nickPickerEl.value?.hasCandidates()) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (!e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        nickPickerEl.value.moveActive(e.key === 'ArrowUp' ? -1 : 1);
        commandNavigated = commandCtx !== null;
        return;
      }
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !commandEnterSends())) {
      e.preventDefault();
      nickPickerEl.value.confirmActive();
      return;
    }
  }
  // The `#`-channel picker owns the same keys the same way (#221). refreshPicker
  // keeps it and the nick picker from being open at once.
  if (channelPickerOpen.value && channelPickerEl.value?.hasCandidates()) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (!e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        channelPickerEl.value.moveActive(e.key === 'ArrowUp' ? -1 : 1);
        commandNavigated = commandCtx !== null;
        return;
      }
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !commandEnterSends())) {
      e.preventDefault();
      channelPickerEl.value.confirmActive();
      return;
    }
  }
  // The command picker (#533): Enter accepts the highlighted row, but sends once
  // what is typed stands on its own (`/away`, `/dcc list`), and in the two pickers
  // above when a command's argument opened them and no arrow chose a row.
  if (commandPickerOpen.value && commandPickerEl.value?.hasCandidates()) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (!e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        commandPickerEl.value.moveActive(e.key === 'ArrowUp' ? -1 : 1);
        commandNavigated = true;
        return;
      }
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !commandEnterSends())) {
      e.preventDefault();
      commandPickerEl.value.confirmActive();
      return;
    }
  }
  // The compact nick strip. Enter always sends: the strip is prefix-less and opens
  // on any plain word that matches a nick, so the send key must not complete (#221).
  if (overlay.nickOpen && hasNickCandidates()) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeStrip();
      return;
    }
    if (
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown' ||
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight'
    ) {
      if (!e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        const forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
        moveNickActive(forward ? 1 : -1);
        return;
      }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      confirmNickActive();
      return;
    }
  }
  // The emoji strip. `:shortcode` is an explicit prefix, so Enter confirms (#221).
  // Bare Left/Right cannot move the caret while the strip is up.
  if (overlay.emojiOpen && hasEmojiCandidates()) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeEmojiStrip();
      return;
    }
    if (
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown' ||
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight'
    ) {
      if (!e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        const forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
        moveEmojiActive(forward ? 1 : -1);
        return;
      }
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault();
      confirmEmojiActive();
      return;
    }
  }
  // Desktop emoji picker (#348). Escape is left to the popover's own document
  // listener.
  if (emojiPickerOpen.value && emojiPickerEl.value?.hasCandidates()) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (!e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        emojiPickerEl.value.moveActive(e.key === 'ArrowUp' ? -1 : 1);
        return;
      }
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault();
      emojiPickerEl.value.confirmActive();
      return;
    }
  }
  // The history recall menu takes precedence over the inline Up/Down history walk
  // below. Escape is left to the popover's own document listener.
  if (historyPickerOpen.value && historyPickerEl.value?.hasCandidates()) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (!e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        historyPickerEl.value.moveActive(e.key === 'ArrowUp' ? -1 : 1);
        return;
      }
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault();
      historyPickerEl.value.confirmActive();
      return;
    }
  }
  // Escape drops a pending reply (#993) only when no picker will take it: the
  // pickers close from their own document listeners, which run after this one.
  if (
    e.key === 'Escape' &&
    !e.shiftKey &&
    replies.forKey(networks.activeKey) &&
    !(pickerOpen.value && (!commandCtx || nickPickerEl.value?.hasCandidates())) &&
    !(channelPickerOpen.value && (!commandCtx || channelPickerEl.value?.hasCandidates())) &&
    !commandPickerOpen.value &&
    !emojiPickerOpen.value &&
    !historyPickerOpen.value &&
    // The usage line keeps a popover up with nothing listed; Escape dismisses
    // that first.
    !(usage.value && (pickerOpen.value || channelPickerOpen.value || usageAlone.value))
  ) {
    e.preventDefault();
    cancelReply();
    return;
  }
  if (e.key === 'Enter') {
    // submit() handles its own errors, so it is not awaited.
    if (e.shiftKey) return;
    e.preventDefault();
    submit();
    return;
  }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    // Alt+Arrow is buffer navigation (useKeyboardShortcuts); Shift+Arrow extends
    // the selection.
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const el = inputEl.value;
    // No preventDefault: the browser moves the caret first, which handles
    // soft-wrapped rows and \n lines. If the caret has not moved by the next
    // frame, walk input history (#367).
    if (el && el.selectionStart === el.selectionEnd) {
      const before = el.selectionStart ?? 0;
      const key = e.key;
      requestAnimationFrame(() => {
        if (el.isConnected && el.selectionStart === before && el.selectionEnd === before) {
          walkHistory(key);
        }
      });
    }
    return;
  }
  // Home/End and macOS Cmd+←/→ jump to the logical-line edge (text between
  // newlines), not the soft-wrap row (#234). Ctrl/Alt/Meta+Home/End stay native,
  // so Ctrl+Home/End still reaches the document ends on Windows/Linux.
  const bareHomeEnd =
    (e.key === 'Home' || e.key === 'End') && !e.ctrlKey && !e.altKey && !e.metaKey;
  const macCmdArrow =
    isMac &&
    e.metaKey &&
    !e.altKey &&
    !e.ctrlKey &&
    (e.key === 'ArrowLeft' || e.key === 'ArrowRight');
  if (bareHomeEnd || macCmdArrow) {
    const el = inputEl.value;
    if (el) {
      e.preventDefault();
      if (completion) resetCompletion();
      const toStart = e.key === 'Home' || e.key === 'ArrowLeft';
      const value = el.value;
      const dir = el.selectionDirection;
      const selStart = el.selectionStart ?? 0;
      const selEnd = el.selectionEnd ?? 0;
      // selectionDirection is 'backward' only after a leftward grow.
      const activeEdge = dir === 'backward' ? selStart : selEnd;
      const target = toStart
        ? logicalLineStart(value, activeEdge)
        : logicalLineEnd(value, activeEdge);
      if (e.shiftKey) {
        const anchor = dir === 'backward' ? selEnd : selStart;
        el.setSelectionRange(
          Math.min(anchor, target),
          Math.max(anchor, target),
          target < anchor ? 'backward' : 'forward',
        );
      } else {
        el.setSelectionRange(target, target);
      }
    }
    return;
  }
  if (e.key !== 'Tab') {
    if (completion) resetCompletion();
    return;
  }
  // The system buffer and a server buffer take commands and no chat, so Tab
  // completes a command line there and is otherwise left to the browser.
  const commandsOnly = !sendable.value;
  if (commandsOnly && !((isSystemBuffer.value || isServer.value) && !isPaused.value)) return;
  const el = inputEl.value;
  if (!el) return;
  if (commandsOnly && !completion) {
    const at = el.selectionStart ?? text.value.length;
    const here = completionContext(text.value, at, aliases.aliases);
    if (!here || !commandTabMatches(here).length) return;
  }
  e.preventDefault();

  // A session cycles only while the caret is where the last insertion left it: a
  // click moves the caret with no keydown, and prefix/tail would then rewrite
  // the wrong span.
  if (completion && (el.selectionStart ?? -1) !== completion.caret) resetCompletion();

  if (completion) {
    const dir = e.shiftKey ? -1 : 1;
    const n = completion.matches.length;
    if (n === 0) return;
    completion.index = (completion.index + dir + n) % n;
    applyCompletion();
    return;
  }

  const value = text.value;
  const cursor = el.selectionStart ?? value.length;

  // A command line with its picker dismissed (Escape) still completes in place,
  // through the same candidates the picker would have listed (#533).
  const ctx = completionContext(value, cursor, aliases.aliases);
  const commandMatches = ctx ? commandTabMatches(ctx) : [];
  if (ctx && commandMatches.length) {
    completion = {
      prefix: value.slice(0, ctx.start),
      tail: value.slice(ctx.end),
      suffix: ' ',
      matches: commandMatches,
      index: 0,
      caret: 0,
    };
    applyCompletion();
    return;
  }
  if (commandsOnly) return;

  const { token, start, end } = tokenAtCursor(value, cursor);
  if (!token) return;

  const buf = buffer.value;
  if (!buf || !active.value) return;
  const networkId = active.value.networkId;

  // `#` only (#724): this asks which sigil was typed, not whether a target is a channel.
  // Widening it would make a leading `+` or `!` in prose complete channel names.
  const isChannel = token.startsWith('#');
  // Neither sigil belongs in the matched prefix: nicks starting with '@' match
  // nothing. '#' stays in the result, as part of the channel name.
  const stripped = isChannel || token.startsWith('@') ? token.slice(1) : token;
  const matches = isChannel
    ? buildChannelMatches(networkId, token)
    : buildNickMatches(buf, networkId, stripped);
  if (!matches.length) return;

  const prefix = value.slice(0, start);
  const tail = value.slice(end);
  const suffix = !isChannel && isAtLineStart(prefix) ? addressSuffix() : '';

  completion = { prefix, tail, suffix, matches, index: 0, caret: 0 };
  applyCompletion();
}

function closePicker() {
  pickerOpen.value = false;
  pickerQuery.value = '';
  pickerTokenStart = -1;
  pickerTokenEnd = -1;
  closeCommandPicker();
}

function closeChannelPicker() {
  channelPickerOpen.value = false;
  channelPickerQuery.value = '';
  channelPickerTokenStart = -1;
  channelPickerTokenEnd = -1;
  closeCommandPicker();
}

// Also drops `commandCtx`: every teardown path closes the nick or channel picker,
// and that must end a command completion whichever of the three showed it.
function closeCommandPicker() {
  commandPickerOpen.value = false;
  if (commandPickerRows.value.length) commandPickerRows.value = NO_ROWS;
  commandCtx = null;
  commandNavigated = false;
}

// The verb a usage line would be for: the line's first word, once a space ends it.
function usageVerb(value: string): string | null {
  return /^\/(\S+)\s/.exec(value)?.[1].toLowerCase() ?? null;
}

// Runs on every edit and caret move: the caret alone says which argument is marked.
function refreshUsage(): void {
  const el = inputEl.value;
  const value = text.value;
  const verb = usageVerb(value);
  if (usageDismissedFor !== verb) usageDismissedFor = null;
  const commandsOnly = (isSystemBuffer.value || isServer.value) && !isPaused.value;
  const applies = commandsOnly || (sendable.value && !!active.value);
  const next =
    el && applies && verb !== null && usageDismissedFor === null
      ? usageHint(
          value,
          el.selectionStart ?? value.length,
          aliases.aliases,
          active.value?.networkId == null,
        )
      : null;
  if (next || usage.value) usage.value = next;
}

// The text can change under a showing line with no keystroke: a recalled
// entry, a draft cleared from another device.
watch(
  () => text.value,
  () => {
    if (usage.value) refreshUsage();
  },
  { flush: 'post' },
);

function closeUsage(): void {
  if (usage.value) usage.value = null;
}

// Nothing else is up to carry the usage line, so the command picker shows it
// with no rows. Not while a strip is: on a phone that sits where this would.
const usageAlone = computed(
  () =>
    usage.value !== null &&
    !pickerOpen.value &&
    !channelPickerOpen.value &&
    !commandPickerOpen.value &&
    !emojiPickerOpen.value &&
    !historyPickerOpen.value &&
    !overlay.nickOpen &&
    !overlay.emojiOpen,
);

// A popover's own `close` (Escape, a tap outside) puts the usage line away too.
function onPickerDismissed(close: () => void): void {
  if (usage.value) {
    usageDismissedFor = usageVerb(text.value);
    usage.value = null;
  }
  close();
}

// The lists a command's grammar can name that only this component can read.
// Nicks and channels open their own pickers.
function liveCandidates(kind: LiveKind, query: string, preceding: readonly string[]): Candidate[] {
  // A value that holds spaces keeps the one a pick left after it.
  const q = query.trimEnd().toLowerCase();
  const named = (names: readonly string[]): Candidate[] =>
    names.filter((n) => n.toLowerCase().startsWith(q)).map((value) => ({ value, kind }));
  switch (kind) {
    case 'setting': {
      // Keys are dotted paths, so a word from the middle (`compact`) has to find
      // its key too. Prefix matches lead.
      // After `-buffer` or `-network`, only the keys that can be set there, each
      // with its value here (#1768).
      const where = preceding.map(scopeFlag).find(Boolean) ?? null;
      const here = scopeOf(networks.activeKey ? buffers.byKey(networks.activeKey) : null);
      const exposed = REGISTRY.filter(
        (o) =>
          settingExposed(o) && (!where || (where === 'network' ? !!o.scope : o.scope === 'buffer')),
      );
      const row = (o: SettingOption): Candidate => ({
        value: o.key,
        detail: formatSettingValue(
          o,
          where ? settings.effectiveFor(o.key, here) : settings.effective(o.key),
        ),
        kind,
      });
      return [
        ...exposed.filter((o) => o.key.startsWith(q)),
        ...exposed.filter((o) => !o.key.startsWith(q) && o.key.includes(q)),
      ].map(row);
    }
    case 'settingValue': {
      const opt = lookupSetting(preceding.find((word) => !scopeFlag(word)) ?? '');
      if (opt?.type === 'bool') return named(['on', 'off']);
      if (opt?.type === 'enum') {
        return opt.choices
          .filter((c) => c.toLowerCase().startsWith(q))
          .map((value) => ({
            value,
            ...(opt.choiceLabels?.[value] ? { detail: opt.choiceLabels[value] } : {}),
            kind,
          }));
      }
      return [];
    }
    case 'theme':
      return named(useThemesStore().all.map((t) => t.name));
    case 'category': {
      // `/category` reads quotes too.
      const bare = q.replace(/^["']/, '');
      return categories.categories
        .filter((c) => c.name.toLowerCase().startsWith(bare))
        .map((c) => ({
          value: /[\s"'\\]/.test(c.name) ? `"${c.name.replace(/(["\\])/g, '\\$1')}"` : c.name,
          kind,
        }));
    }
    case 'network': {
      // `/network` reads quotes, and a name with a space needs them.
      const bare = q.replace(/^["']/, '');
      const quote = (name: string) =>
        /[\s"'\\]/.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}"` : name;
      return [
        // It takes an id too, and an id typed in full is not the start of a name.
        ...networks.networks
          .filter((n) => String(n.id) === bare)
          .map((n) => ({ value: bare, detail: n.name, kind })),
        ...networks.networks
          .filter((n) => n.name.toLowerCase().startsWith(bare))
          .map((n) => ({ value: quote(n.name), kind })),
      ];
    }
    case 'avatarSet':
      return named(useAvatarSetsStore().all.map((a) => a.name));
    case 'alias':
      return aliases.aliases
        .filter((a) => a.name.startsWith(q.replace(/^\/+/, '')))
        .map((a) => ({ value: a.name, detail: a.body, kind }));
    default:
      return [];
  }
}

// Everything a command completion replaces when it opens.
function closeSuggesters(): void {
  closePicker();
  closeStrip();
  closeChannelPicker();
  closeEmojiStrip();
  closeEmojiPicker();
}

// False when there is nothing to complete at the caret; refreshPicker then
// carries on, so `/me @al` still finds a nick.
function refreshCommandCompletion(value: string, cursor: number): boolean {
  const ctx = completionContext(value, cursor, aliases.aliases);
  if (!ctx) {
    closeCommandPicker();
    return false;
  }
  // A row the arrows chose stays chosen while the token it answers is the same.
  const prev = commandCtx;
  const navigated =
    commandNavigated &&
    prev !== null &&
    prev.type === ctx.type &&
    prev.start === ctx.start &&
    prev.query === ctx.query;
  const own = ownPickerFor(ctx);
  if (ctx.type === 'argument' && own === 'nick') {
    closeSuggesters();
    pickerOpen.value = true;
    // A leading `@` is tolerated, as on the strip.
    pickerQuery.value = ctx.query.replace(/^@/, '');
    pickerTokenStart = ctx.start;
    pickerTokenEnd = ctx.end;
  } else if (ctx.type === 'argument' && own === 'channel') {
    closeSuggesters();
    channelPickerOpen.value = true;
    channelPickerQuery.value = ctx.query;
    channelPickerTokenStart = ctx.start;
    channelPickerTokenEnd = ctx.end;
  } else {
    const rows = candidatesFor(ctx, {
      agnosticOnly: active.value?.networkId == null,
      aliases: aliases.aliases,
      live: liveCandidates,
    });
    if (!rows.length) {
      closeCommandPicker();
      return false;
    }
    closeSuggesters();
    commandPickerRows.value = rows;
    commandPickerOpen.value = true;
  }
  commandCtx = ctx;
  commandNavigated = navigated;
  return true;
}

// A slot that can only be a nick or a channel uses that picker. The grammar
// decides which (`/invite` takes either first), not the sigil: `/join &lo` is
// a channel.
function ownPickerFor(ctx: CompletionContext): 'nick' | 'channel' | null {
  if (ctx.type !== 'argument') return null;
  if (ctx.kind !== 'nick' && ctx.kind !== 'channel') return null;
  const only = ctx.slots.every(
    (sl) => sl.type === 'live' && (sl.kind === 'nick' || sl.kind === 'channel'),
  );
  if (!only) return null;
  // A target is often either (`/notice #chan`); what was typed says which.
  return isChannelTarget(ctx.query) ? 'channel' : ctx.kind;
}

// What Tab walks through in place for a command context: the nick or channel
// list where the grammar asks for one, the command picker's rows otherwise.
function commandTabMatches(ctx: CompletionContext): string[] {
  const networkId = active.value?.networkId;
  const buf = buffer.value;
  const own = networkId == null ? null : ownPickerFor(ctx);
  if (ctx.type === 'argument' && networkId != null && own === 'nick') {
    return buf ? buildNickMatches(buf, networkId, ctx.query.replace(/^@/, '')) : [];
  }
  if (ctx.type === 'argument' && networkId != null && own === 'channel') {
    return buildChannelMatches(networkId, ctx.query);
  }
  return candidatesFor(ctx, {
    agnosticOnly: networkId == null,
    aliases: aliases.aliases,
    live: liveCandidates,
  }).map((c) => c.value);
}

// Whether Enter sends the line instead of accepting the highlighted row. A row
// the arrows chose is accepted. Otherwise the command picker sends when what is
// typed already stands, and a nick or channel argument sends: the lists hold
// who is here, not everyone `/msg` can reach.
function commandEnterSends(): boolean {
  const ctx = commandCtx;
  if (!ctx) return false;
  if (commandNavigated) return false;
  if (commandPickerOpen.value) return isComplete(ctx, commandPickerRows.value);
  return true;
}

// Picks whose next slot has its own list (`/jo` + Tab lands on `/join ` with
// the channels up). A value ends its slot.
const CHAINS: ReadonlySet<Candidate['kind']> = new Set(['command', 'keyword', 'setting']);

function onCommandPickerSelect(row: Candidate): void {
  const ctx = commandCtx;
  // The rows answer the token as it was when they were listed. The caret may
  // have moved since (Home), or the draft changed under it from another device.
  const el = inputEl.value;
  const now = completionContext(
    text.value,
    el?.selectionStart ?? text.value.length,
    aliases.aliases,
  );
  if (!ctx || !now || now.start !== ctx.start || now.end !== ctx.end || now.query !== ctx.query) {
    closeCommandPicker();
    refreshPicker();
    return;
  }
  commitCompletion({
    start: ctx.start,
    end: ctx.end,
    pick: row.value,
    suffix: ' ',
    matches: commandPickerRows.value.map((r) => r.value),
  });
  // Queued behind applyCompletion's own microtask, which is what parks the caret.
  if (CHAINS.has(row.kind)) queueMicrotask(() => refreshPicker());
}

function closeHistoryPicker() {
  historyPickerOpen.value = false;
}

function closeStrip() {
  setNickStrip(false);
  stripTokenStart = -1;
  stripTokenEnd = -1;
}

function closeEmojiStrip() {
  setEmojiStrip(false);
  emojiTokenStart = -1;
  emojiTokenEnd = -1;
}

function closeEmojiPicker() {
  emojiPickerOpen.value = false;
  emojiPickerQuery.value = '';
  emojiTokenStart = -1;
  emojiTokenEnd = -1;
}

// The emoji table is a lazy chunk, so matches are re-derived from live text
// once it resolves.
async function showEmojiStrip() {
  const mod = await loadEmoji().catch(() => null);
  if (!mod) {
    closeEmojiStrip();
    return;
  }
  const el = inputEl.value;
  if (!el) {
    closeEmojiStrip();
    return;
  }
  const value = text.value;
  const sc = findActiveShortcode(value, el.selectionStart ?? value.length);
  if (!sc || sc.name.length < 2) {
    closeEmojiStrip();
    return;
  }
  const matches = mod.searchEmoji(sc.name);
  if (!matches.length) {
    closeEmojiStrip();
    return;
  }
  setEmojiStrip(true, matches);
  emojiTokenStart = sc.start;
  emojiTokenEnd = sc.end;
}

// No trailing space: emoji often run together, and the typed-out auto-convert
// adds none.
function onEmojiSelect(item: EmojiMatch): void {
  const value = text.value;
  // The draft may have shifted during the async strip refresh; skip rather than
  // splice into the wrong span.
  const sc = emojiTokenStart >= 0 ? findActiveShortcode(value, emojiTokenEnd) : null;
  if (!sc || sc.start !== emojiTokenStart) {
    closeEmojiStrip();
    closeEmojiPicker();
    return;
  }
  const before = value.slice(0, sc.start);
  const after = value.slice(sc.end);
  cycling = true;
  text.value = before + item.emoji + after;
  cycling = false;
  closeEmojiStrip();
  closeEmojiPicker();
  queueMicrotask(() => {
    const el = inputEl.value;
    if (!el) return;
    const caret = before.length + item.emoji.length;
    el.focus();
    el.setSelectionRange(caret, caret);
  });
}

// Runs when the closing `:` of a known shortcode is typed. The match is
// re-validated against live text after the chunk loads.
async function maybeConvertShortcode() {
  const el = inputEl.value;
  if (!el) return;
  const sc = findCompletedShortcode(text.value, el.selectionStart ?? text.value.length);
  if (!sc) return;
  const mod = await loadEmoji().catch(() => null);
  if (!mod) return;
  const emoji = mod.emojiForShortcode(sc.name);
  if (!emoji) return;
  const el2 = inputEl.value;
  if (!el2) return;
  const value = text.value;
  const fresh = findCompletedShortcode(value, el2.selectionStart ?? value.length);
  if (!fresh || fresh.name !== sc.name) return;
  const before = value.slice(0, fresh.start);
  const after = value.slice(fresh.end);
  cycling = true;
  text.value = before + emoji + after;
  cycling = false;
  closeEmojiStrip();
  queueMicrotask(() => {
    const e2 = inputEl.value;
    if (!e2) return;
    const caret = before.length + emoji.length;
    e2.focus();
    e2.setSelectionRange(caret, caret);
  });
}

function refreshPicker(): void {
  refreshSuggesters();
  refreshUsage();
}

function refreshSuggesters() {
  const el = inputEl.value;
  if (!el) {
    closePicker();
    closeStrip();
    closeEmojiStrip();
    closeChannelPicker();
    return;
  }
  const value = text.value;
  const cursor = el.selectionStart ?? value.length;

  // A slash-command line asks the command's grammar first (#533); free text and
  // unknown verbs fall through.
  if (refreshCommandCompletion(value, cursor)) return;

  // A `:shortcode` owns the suggester slot the nick UIs share. A 2+ character
  // query keeps `:D` / `:P` from opening it (#348), so Enter never swaps one for
  // an emoji (#402).
  const emojiOnStrip = isMobile.value;
  const shortcode = findActiveShortcode(value, cursor);
  if (shortcode && shortcode.name.length >= 2) {
    closePicker();
    closeStrip();
    closeChannelPicker();
    if (emojiOnStrip) {
      closeEmojiPicker();
      void showEmojiStrip();
    } else {
      closeEmojiStrip();
      emojiPickerOpen.value = true;
      emojiPickerQuery.value = shortcode.name;
      emojiTokenStart = shortcode.start;
      emojiTokenEnd = shortcode.end;
    }
    return;
  }
  closeEmojiStrip();
  closeEmojiPicker();

  const { token, start, end } = tokenAtCursor(value, cursor);

  // The channel picker has no strip variant (#154) and hides itself when nothing
  // matches. Only `#` triggers it (#724): `+` or `!` would open it mid-sentence.
  if (token.startsWith('#')) {
    closePicker();
    closeStrip();
    channelPickerOpen.value = true;
    channelPickerQuery.value = token;
    channelPickerTokenStart = start;
    channelPickerTokenEnd = end;
    return;
  }
  closeChannelPicker();

  if (token.startsWith('/')) {
    closePicker();
    closeStrip();
    return;
  }

  // `@` opts in to the vertical picker; anything else goes to the strip, or to
  // nothing without one. Mobile always has the strip, desktop only with the setting.
  const stripEnabled = isMobile.value || !!settings.effective('input.suggestion_strip_on_desktop');
  const useStrip = stripEnabled && !token.startsWith('@');

  if (useStrip) {
    // Dropping the `@` skips the picker branch below, so close the picker here.
    if (pickerOpen.value) closePicker();
    // Min length 2 keeps the strip from flashing on every single-letter word.
    const prefix = token.startsWith('@') ? token.slice(1) : token;
    if (prefix.length >= 2) {
      const buf = buffer.value;
      const items =
        buf && active.value ? buildNickStripItems(buf, active.value.networkId, prefix) : [];
      if (items.length > 0) {
        setNickStrip(true, items);
        stripTokenStart = start;
        stripTokenEnd = end;
      } else {
        closeStrip();
      }
    } else {
      closeStrip();
    }
    return;
  }

  if (!token.startsWith('@')) {
    if (pickerOpen.value) closePicker();
    return;
  }
  if (overlay.nickOpen) closeStrip();
  pickerOpen.value = true;
  pickerQuery.value = token.slice(1);
  pickerTokenStart = start;
  pickerTokenEnd = end;
}

function onPickerSelect(nick: string): void {
  if (pickerTokenStart < 0) {
    closePicker();
    return;
  }
  const buf = buffer.value;
  const networkId = active.value?.networkId;
  // A nick at the start of a line is being addressed; mid-sentence gets a space.
  // The suffix rides on the completion session so a Tab walk seeded here
  // reproduces it: re-derived, in-place Tab would append nothing mid-sentence.
  const suffix = isAtLineStart(text.value.slice(0, pickerTokenStart)) ? addressSuffix() : ' ';
  // pickerQuery is read before commitCompletion, which clears it.
  commitCompletion({
    start: pickerTokenStart,
    end: pickerTokenEnd,
    pick: nick,
    suffix,
    matches: buf && networkId != null ? buildNickMatches(buf, networkId, pickerQuery.value) : [],
  });
}

function onChannelPickerSelect(channel: string): void {
  if (channelPickerTokenStart < 0) {
    closeChannelPicker();
    return;
  }
  const networkId = active.value?.networkId;
  const token = text.value.slice(channelPickerTokenStart, channelPickerTokenEnd);
  // The sent `#channel` renders as a join link for the recipient (#154).
  commitCompletion({
    start: channelPickerTokenStart,
    end: channelPickerTokenEnd,
    pick: channel,
    suffix: ' ',
    matches: networkId == null ? [] : buildChannelMatches(networkId, token),
  });
}

function onStripSelect(nick: string): void {
  if (stripTokenStart < 0) {
    closeStrip();
    return;
  }
  const buf = buffer.value;
  const networkId = active.value?.networkId;
  const draft = text.value;
  const suffix = isAtLineStart(draft.slice(0, stripTokenStart)) ? addressSuffix() : ' ';
  const token = draft.slice(stripTokenStart, stripTokenEnd);
  commitCompletion({
    start: stripTokenStart,
    end: stripTokenEnd,
    pick: nick,
    suffix,
    matches: buf && networkId != null ? buildNickMatches(buf, networkId, token) : [],
  });
}

// focusForReply focuses in a microtask so iOS raises the keyboard from the
// originating tap.
function addressInComposer(nick: string): void {
  if (!active.value || !nick) return;
  const cur = text.value;
  // The address belongs to the answer, under any quote lines (#1119).
  const { quotes, body } = splitQuoteBlock(cur);
  if (!isAddressedTo(body, nick)) {
    focusForReply(quotes + nick + addressSuffix() + body);
    // Cancelling the pending reply (#993) takes back only what this inserted.
    if (networks.activeKey) replies.markAddressed(networks.activeKey, nick);
  } else {
    focusForReply(cur);
  }
  dropReplyUnderQuote();
}

// A send carries one reply tag, and without draft/multiline it rides the first
// wire line, which would be the quote. So a Reply under a quote (#1119) keeps
// only its `nick: `.
function dropReplyUnderQuote(): void {
  if (splitQuoteBlock(text.value).quotes) replies.cancel(networks.activeKey);
}

// Quote (#1119): the `> <nick> text` line goes above the answer, under earlier
// quotes, clipped to one wire line as it will go out (chatBody). A pending
// Reply is cancelled, for the reason in dropReplyUnderQuote.
function quoteIntoDraft(source: QuoteSource): void {
  if (!active.value || !source.nick) return;
  // A /command in the draft would go out as channel text once a line sat above it.
  const { body } = splitQuoteBlock(text.value);
  if (body.startsWith('/') && !body.startsWith('//')) {
    toasts.push({
      title: 'Clear the /command first',
      body: 'A quote above it would send the command as text.',
      kind: 'warn',
      ttlMs: 5000,
    });
    return;
  }
  cancelReply();
  const line = quoteLineFor(source, lineBudget(undefined, false), (s) => byteLen(chatBody(s)));
  const after = splitQuoteBlock(text.value);
  focusForReply(after.quotes + line + '\n' + after.body);
}

// Reply on your own line (#997): the same landing, with the draft as it is.
function focusInComposer(): void {
  if (!active.value) return;
  focusForReply(text.value);
  dropReplyUnderQuote();
}

function focusForReply(draft: string): void {
  // setInputAndCaretEnd suppresses onInput, so stale Tab-completion and
  // history-walk state is cleared here.
  resetCompletion();
  resetHistoryNav();
  setInputAndCaretEnd(draft);
  queueMicrotask(() => inputEl.value?.focus());
}

function toggleHistory(): void {
  if (historyPickerOpen.value) {
    closeHistoryPicker();
    return;
  }
  // The prompt button renders only with history, but the list can empty between
  // render and tap.
  if (!hasHistory.value) return;
  closePicker();
  closeStrip();
  closeChannelPicker();
  closeEmojiStrip();
  closeEmojiPicker();
  closeColorPicker();
  closeEmojiPanel();
  historyPickerOpen.value = true;
}

// The current draft is discarded, not stashed.
function onHistorySelect(entry: string, index: number): void {
  closeHistoryPicker();
  // setInputAndCaretEnd suppresses onInput, so stale Tab-completion and
  // history-walk state is cleared here.
  resetCompletion();
  resetHistoryNav();
  setInputAndCaretEnd(entry);
  // Restores the reply it went out with, as an Up-arrow recall does.
  if (active.value) setActiveReply(inputHistory.replyAt(buffer.value?.id, index));
  queueMicrotask(() => inputEl.value?.focus());
}

// The equality check skips events reporting the value the model already holds,
// which would otherwise fire a typing notification and a draft flush.
function syncModelFromDom() {
  const el = inputEl.value;
  if (!el || el.value === text.value) return;
  text.value = el.value;
}

// While a composition is live the drafts store drops remote updates for the
// buffer and defers the flush. Blur and buffer switch also call endComposition,
// so a missed compositionend cannot suppress them indefinitely.
function onCompositionStart() {
  const a = active.value;
  if (a && !isSystemBuffer.value) drafts.beginComposition(a.networkId, a.target);
}

function onCompositionEnd() {
  drafts.endComposition();
  syncModelFromDom();
}

function onInput() {
  // These two run ahead of the `cycling` guard so they hold for programmatic
  // rewrites (history recall, completion, inserts) too: a split-confirm token
  // must not outlive the draft it was given for.
  pendingSplitConfirm = false;
  publishComposing(text.value);
  if (cycling) return;
  // These two come before the sendable gate so they also fire on :server:
  // buffers, which are editable but not sendable.
  if (historyIndex !== null) resetHistoryNav();
  closeHistoryPicker();
  if ((isSystemBuffer.value || isServer.value) && !isPaused.value) {
    // System and server buffers take slash commands and no chat: command
    // completion only, no nicks, no typing state.
    if (completion) resetCompletion();
    const el = inputEl.value;
    // Nothing below runs here to close a picker the caret has left behind.
    if (!el || !refreshCommandCompletion(text.value, el.selectionStart ?? text.value.length)) {
      closeSuggesters();
    }
    refreshUsage();
    return;
  }
  if (!sendable.value || !active.value) {
    closeUsage();
    return;
  }
  if (completion) resetCompletion();
  void maybeConvertShortcode();
  refreshPicker();
  const { networkId, target } = active.value;
  const trimmed = text.value.trim();

  if (trimmed === '' || text.value.startsWith('/')) {
    if (typingState) {
      sendTyping(networkId, target, 'done');
      typingState = null;
      typingTarget = null;
    }
    clearInactivityTimer();
    return;
  }

  const now = Date.now();
  if (typingState !== 'active' || now - lastActiveSentAt > 3000) {
    sendTyping(networkId, target, 'active');
    typingState = 'active';
    typingTarget = { networkId, target };
    lastActiveSentAt = now;
  }

  clearInactivityTimer();
  const tNet = networkId;
  const tTarget = target;
  inactivityTimer = setTimeout(() => {
    if (typingState === 'active' && text.value.trim() !== '') {
      sendTyping(tNet, tTarget, 'paused');
      typingState = 'paused';
    }
    inactivityTimer = null;
  }, 3000);
}

watch(active, (newActive, oldActive) => {
  resetCompletion();
  closeUsage();
  usageDismissedFor = null;
  closePicker();
  closeStrip();
  closeChannelPicker();
  closeEmojiStrip();
  closeEmojiPicker();
  closeColorPicker();
  closeEmojiPanel();
  closeHistoryPicker();
  resetHistoryNav();
  // A split-confirm token does not transfer between buffers.
  pendingSplitConfirm = false;
  // Release the store's write-guard for the buffer being left, or a stale
  // composing mark suppresses its remote updates.
  drafts.endComposition();
  // Flush the outgoing buffer's pending draft so other tabs see the latest body.
  if (oldActive) drafts.flushBuffer(oldActive.networkId, oldActive.target);
  if (
    oldActive &&
    (!newActive ||
      oldActive.target !== newActive.target ||
      oldActive.networkId !== newActive.networkId)
  ) {
    endTypingTo(oldActive);
  }
  // A bare switch does not run the `text` setter, so the split estimate is
  // recomputed here.
  if (newActive) {
    publishComposing(text.value);
  } else {
    setComposingState({ chunks: 0, isAction: false });
  }
});

function onPagehide() {
  // The WS may already be closing, so un-flushed drafts go out through
  // sendBeacon. Idempotent on the server.
  drafts.flushAllForBeacon();
}

onBeforeUnmount(() => {
  if (active.value) endTypingTo(active.value);
  if (unsubInsert) {
    unsubInsert();
    unsubInsert = null;
  }
  if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPagehide);
  // Overlay state is a module-level singleton: an unmounted instance would
  // leak its open strip/picker into the next.
  closeStrip();
  closeEmojiStrip();
  closeEmojiPicker();
  closeColorPicker();
  closeEmojiPanel();
  setUploadMenuOpen(false);
});

function insertUrlAtCaret(url: string): void {
  const el = inputEl.value;
  const current = text.value;
  if (!el) {
    text.value = current ? `${current} ${url}` : url;
    return;
  }
  const next = insertWithPadding(
    current,
    el.selectionStart ?? current.length,
    el.selectionEnd ?? current.length,
    url,
  );
  cycling = true;
  text.value = next.text;
  cycling = false;
  queueMicrotask(() => {
    const e2 = inputEl.value;
    if (!e2) return;
    e2.focus();
    e2.setSelectionRange(next.caret, next.caret);
  });
}

let unsubInsert: (() => boolean) | null = null;
onMounted(() => {
  unsubInsert = onInsertUrl(insertUrlAtCaret);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPagehide);
  // Re-registered on every mount so the closures bind to the live `text`/`inputEl`.
  setComposerOverlayHandlers({
    onNickSelect: onStripSelect,
    onEmojiSelect,
    onColorApply: onApplyColor,
    onStyleApply: onApplyStyle,
    onColorReset: onPickReset,
    onColorClose: closeColorPicker,
    onEmojiInsert: onInsertEmoji,
    onEmojiDismiss: dismissEmojiPanel,
    onPickFile,
    onPickCamera,
    onAddress: addressInComposer,
    onFocus: focusInComposer,
    onCancelReply: cancelReply,
    onQuote: quoteIntoDraft,
  });
});

// Paste, file-pick and drop each open the limits modal (useAccountLimits.ts)
// when the account cannot upload, rather than swallowing the file.
function onPaste(e: ClipboardEvent): void {
  if (!sendable.value) return;
  if (settings.effective('uploads.paste.enabled') === false) return;
  const file = pastedUploadFile(e);
  if (!file) return;
  e.preventDefault();
  if (!auth.canUpload) {
    limits.open();
    return;
  }
  uploads.upload(file).catch(() => {
    /* failure visible via status bar */
  });
}

function onPickFile() {
  fileInputEl.value?.click();
}

function onPickCamera() {
  cameraInputEl.value?.click();
}

// Serves both inputs: a captured photo arrives as a plain File.
function onFileSelected(e: Event): void {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !sendable.value) return;
  if (!auth.canUpload) {
    limits.open();
    return;
  }
  uploads.upload(file, file.name).catch(() => {});
}

// The second half of `/theme import` (#1507): the picker closed with a file.
async function onThemeImportFile(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  const reply = themeImportReply;
  themeImportReply = null;
  if (!file || !reply) return;
  try {
    // Refused by size before it is read: a wrong file must not freeze the tab.
    if (file.size > THEME_FILE_MAX_BYTES) throw new Error('that file is too large to be a theme');
    const { theme, dropped } = await useThemesStore().importTheme(
      await file.text(),
      themeNameFromFileName(file.name),
    );
    reply(`imported theme ${theme.name}. /theme apply ${theme.name} to use it.`);
    if (dropped.length) reply(`  ${droppedSettingsNote(dropped.length)}`);
  } catch (err: any) {
    reply(`/theme import: ${err?.message || 'failed'}`);
  }
}

function onDragOver(e: DragEvent): void {
  // No drop zone to light for an account that may not upload.
  if (!sendable.value || !auth.canUpload) return;
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
  dragOver.value = true;
}
function onDragLeave() {
  dragOver.value = false;
}
function onDrop(e: DragEvent): void {
  dragOver.value = false;
  if (!sendable.value) return;
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (!auth.canUpload) {
    limits.open();
    return;
  }
  if (!isUploadableType(file.type, file.name)) return;
  uploads.upload(file, file.name).catch(() => {});
}

defineExpose({
  focus: () => inputEl.value?.focus(),
});

/**
 * commitInput clears before the ACK resolves, so a failed send's text is put back as the draft of
 * the buffer it came from. Not through `text.value`, whose setter targets the buffer active now
 * (`/msg nick text` activates the DM first). Never overwrites a draft typed in the meantime.
 */
function restoreFailedSend(networkId: number, target: string, raw: string): void {
  if (drafts.forBuffer(networkId, target).trim() !== '') return;
  drafts.setLocal(networkId, target, raw);
  // Flushed immediately so a tab close or buffer switch cannot lose it.
  drafts.flushBuffer(networkId, target);
}

function toastSendFailure(error: string, body: string): void {
  const title =
    error === 'disconnected'
      ? 'Disconnected — message not sent'
      : error === 'timeout'
        ? 'Send timed out — message may not have been delivered'
        : error === 'not-connected'
          ? 'Network offline — message not sent'
          : error === 'unknown-network'
            ? 'Network not available — message not sent'
            : 'Message not sent';
  toasts.push({ title, body, kind: 'error', ttlMs: 8000 });
}

// What input history stores in place of a line that held something that must
// not be stored (a FiSH key). Set by the command, taken by commitInput.
let historyKeeps: string | null = null;

// Runs once the send is on the socket, before any ACK. A failed delivery is
// still recoverable via up-arrow.
function commitInput(
  raw: string,
  networkId: number,
  target: string,
  opts: { isChatMessage: boolean; reply?: PendingReply | null },
): void {
  // The reply it went out as rides with the entry: recalled, it's a reply again.
  const reply = opts.reply ?? null;
  // History is stored and sent to every device: never with a FiSH key in it.
  raw = historyKeeps ?? withoutFishKey(raw);
  historyKeeps = null;
  // The buffer the send came from, which is not always the active one.
  const bufferId = idFor(networkId, target);
  inputHistory.add(bufferId, raw, reply);
  socketSend({
    type: 'input-history-add',
    networkId,
    target,
    bufferId,
    text: raw,
    ...(reply ? { reply: { messageId: reply.messageId, addressed: !!reply.addressed } } : {}),
  });
  // Addressed to the buffer the send came from, not through `text.value`, whose
  // setter targets the buffer active now: `/msg nick text` activates the DM
  // before this runs (#4).
  drafts.setLocal(networkId, target, '');
  // Flushed immediately: a quick send then buffer close could otherwise leave
  // the old body on the server.
  drafts.flushBuffer(networkId, target);
  pendingSplitConfirm = false;
  setComposingState({ chunks: 0, isAction: false });
  resetHistoryNav();
  // A command always re-pins, whatever the setting: its output lands here as
  // id-less localInfo rows, which maybeBumpNewBelow skips, so it would sit below
  // the fold unannounced. A send made through a command (/me, /slap) is a message.
  //
  // A buffer scrolled back past the ring (#1711) is still the live view: a
  // command returns to the present, a send follows the setting.
  const onScreen = networks.activeKey ? buffers.byKey(networks.activeKey) : null;
  const keepPosition = settings.effective('chat.keep_position_on_send') === true;
  if (onScreen?.pagedAway && onScreen.networkId != null) {
    if (opts.isChatMessage && keepPosition) return;
    buffers.returnToPresent(onScreen.networkId, onScreen.target);
    requestScrollToBottom();
    return;
  }
  if (!opts.isChatMessage) {
    requestScrollToBottom();
    return;
  }

  // chat.keep_position_on_send opts out of the re-pin (#628), except from a
  // detached buffer (see shouldRepinOnSend). The buffer tested is the active one,
  // not the send's target: `/msg nick text` has already activated the DM, which
  // is never detached.
  const detached = !!onScreen?.detached;
  if (detached) {
    // Sending from a detached slice returns to live: the message went to the
    // live tail, which a detached buffer does not hold, so a plain scroll could
    // never show it.
    const rejoined =
      onScreen?.networkId != null && buffers.reattachToLive(onScreen.networkId, onScreen.target);
    // No request goes out while another history page is in flight. The buffer
    // is then still detached, so the reader stays put with "Return ↓" showing.
    if (!rejoined) return;
  }
  const repin = shouldRepinOnSend({
    keepPosition,
    detached,
  });
  if (repin) requestScrollToBottom();
}

async function submit() {
  resetCompletion();
  closeUsage();
  // A dismissal is for the command it was made on, not the next one of its name.
  usageDismissedFor = null;
  closePicker();
  closeStrip();
  closeChannelPicker();
  closeEmojiStrip();
  closeEmojiPicker();
  closeColorPicker();
  closeEmojiPanel();
  closeHistoryPicker();
  const raw = text.value;
  if (!raw.trim()) return;

  // System buffer (#355): app-scoped, no network. Slash commands run with a
  // null network; plain text has nowhere to go.
  if (isSystemBuffer.value && !active.value) {
    if (isPaused.value) return;
    const escaped = raw.startsWith('//');
    if (raw.startsWith('/') && !escaped) {
      if (!aliases.loaded && aliases.loading) await aliases.settled();
      handleCommand(raw, null, SYSTEM_KEY);
    } else {
      localInfo(null, SYSTEM_KEY, 'Not a command — type /commands to see what you can run here.');
    }
    systemText.value = '';
    resetHistoryNav();
    // Unconditional: chat.keep_position_on_send is for conversations, and here
    // the output is the only thing the send produced.
    requestScrollToBottom();
    return;
  }

  if (!active.value) return;
  const { networkId, target } = active.value;

  // Outgoing-flood gate (#381), counted in messages the channel sees: multiline
  // batches where supported, wire-PRIVMSG splits elsewhere. Commands that do not
  // go out as PRIVMSG count 0. Two typed lines (a Quote above a reply, #1119) pass.
  const { count, wireChunks, isAction, multiline, typedLines } = splitPlan(raw);
  if (isAction && wireChunks > 1) {
    toasts.push({
      title: 'Action message too long',
      body: "Actions can't be split across IRC lines — shorten it and try again.",
      kind: 'error',
      ttlMs: 6000,
    });
    return;
  }
  if (count > 1) {
    const allowSplit = !!settings.effective('chat.allow_split_messages');
    const gate = splitGateFor({ count, allowSplit, confirmed: pendingSplitConfirm, typedLines });
    if (gate !== 'send') {
      pendingSplitConfirm = true;
      if (gate === 'upload') {
        // If the modal is cancelled, pendingSplitConfirm makes the next Send press
        // the override.
        longMessageContent.value = raw;
        longMessageChunks.value = count;
        longMessageMultiline.value = multiline;
        longMessageModalOpen.value = true;
      } else {
        toasts.push({
          title: multiline
            ? `Will send as ${count} messages — Send again to confirm`
            : `Will split into ${count} lines — Send again to confirm`,
          body: 'Enable "Allow long messages to split" in Settings to send splits without confirming.',
          kind: 'warn',
          ttlMs: 7000,
        });
      }
      return;
    }
  }
  pendingSplitConfirm = false;

  // A /command under a quote (#1119) would go out as channel text, `/msg bob …`
  // included, because the draft does not start with it. `//` still escapes.
  const quoted = splitQuoteBlock(raw);
  if (quoted.quotes && quoted.body.startsWith('/') && !quoted.body.startsWith('//')) {
    toasts.push({
      title: "A /command can't go under a quote",
      body: 'Send the quote first, or take it out.',
      kind: 'warn',
      ttlMs: 5000,
    });
    return;
  }

  // `//foo` sends literal `/foo`. History keeps the typed `//foo` so up-arrow
  // round-trips.
  const escapedSlash = raw.startsWith('//');
  if (raw.startsWith('/') && !escapedSlash) {
    const said = commands.chatMessagesSent();
    // Cleared first so a stale ack from an earlier command is not taken for this one's.
    commands.clearCommandAcks();
    // Wait for the alias list: against an empty one, an aliased `/quit` would run
    // the built-in.
    if (!aliases.loaded && aliases.loading) await aliases.settled();
    historyKeeps = null;
    const handled = await handleCommand(raw, networkId, target);
    if (!handled) return;
    // Taken first: a /me that went out as a reply carries it in its origin.
    // More than one only for an alias (#276) that says several things.
    const acks = takeCommandAcks();
    commitInput(raw, networkId, target, {
      isChatMessage: commands.chatMessagesSent() > said,
      reply: acks.find((ack) => ack.origin.reply)?.origin.reply?.reply ?? null,
    });
    if (acks.length) {
      const results = await Promise.all(acks.map((ack) => ack.promise));
      // The line comes back only when none of it went out: a half-delivered
      // alias, typed again, would say the delivered half twice.
      const whole = acks.every((ack) => !ack.origin.partial);
      // A line its buffer answers for is not handed back.
      const quiet = results.some((result) => result.quiet);
      if (whole && !quiet && results.every((result) => !result.ok)) {
        const { origin } = acks[0];
        restoreFailedSend(origin.networkId, origin.target, origin.line);
      }
      acks.forEach((ack, i) => {
        // A row that can be sent again still carries its reply.
        if (!results[i].ok && !results[i].quiet) giveBackReply(ack.origin.reply ?? null);
      });
    }
    return;
  }

  if (!sendable.value) return;
  // A line for a network that is down is neither sent nor held: it stays in
  // the input.
  if (!networks.takesChat(networkId, target)) {
    toastSendFailure('not-connected', raw);
    return;
  }

  // The typed text goes as it is, with `markup`: the server rewrites
  // `||spoiler||`, and typed formatting where input.auto_format reads it, into
  // IRC codes (#1610).
  const wireText = escapedSlash
    ? raw.slice(1)
    : quoted.body.startsWith('//')
      ? quoted.quotes + quoted.body.slice(1)
      : raw;
  const taken = takeReply();
  const pending = socketSendWithAck({
    type: 'send',
    networkId,
    target,
    ...asked(wireText),
    ...(taken ? { replyTo: taken.reply.messageId } : {}),
  });
  if (!pending) {
    // Socket is not open: keep the input and stay out of history.
    giveBackReply(taken);
    toastSendFailure('disconnected', raw);
    return;
  }
  typingState = null;
  typingTarget = null;
  clearInactivityTimer();
  commitInput(raw, networkId, target, { isChatMessage: true, reply: taken?.reply ?? null });
  const result = await pending;
  // A failed or dropped line its buffer shows is not handed back.
  if (!result.ok && !result.quiet) {
    toastSendFailure(result.error ?? 'unknown', raw);
    restoreFailedSend(networkId, target, raw);
    giveBackReply(taken);
  }
}

async function onLongMessageConfirm() {
  if (longMessageUploading.value) return;
  const snapshot = longMessageContent.value;
  longMessageUploading.value = true;
  // Cleared before the upload completes: the pipeline's URL is inserted into
  // whatever is in the field, and has to replace the message, not follow it.
  text.value = '';
  try {
    await uploads.uploadText(snapshot);
    longMessageModalOpen.value = false;
    pendingSplitConfirm = false;
  } catch (_err) {
    // The status bar's upload-failed segment reports the failure.
    text.value = snapshot;
  } finally {
    longMessageUploading.value = false;
  }
}

function onLongMessageCancel() {
  longMessageModalOpen.value = false;
  // pendingSplitConfirm stays set from when the modal opened, so the next Send
  // press goes through.
}
</script>

<style scoped>
.input {
  background: var(--composer-bg);
  display: flex;
  /* Pins the prompt to the first line as the textarea grows. */
  align-items: flex-start;
  gap: 1ch;
  padding: var(--space-4) var(--space-6);
  /* Containing block for the desktop NickPicker's anchor logic. */
  position: relative;
}
.input.drag-over {
  outline: 1px dashed var(--accent);
  outline-offset: -4px;
}
.prompt {
  color: var(--accent);
  white-space: pre;
  user-select: none;
  /* Matches the textarea's line-height so the prompt and first line
     baseline-align. */
  line-height: 1.4;
}
/* Modes stay muted beside the accent nick, as in the status bar (#415). */
.prompt .modes {
  color: var(--fg-muted);
}
.prompt .away {
  color: var(--warn);
}
/* The `>` glyph toggles the recall menu (#204). A pseudo-element enlarges the
   tap target without reflowing the input row. */
.prompt-recall {
  position: relative;
  cursor: pointer;
  /* Disables the iOS double-tap-zoom heuristic and its ~300ms click delay. */
  touch-action: manipulation;
}
.prompt-recall::before {
  content: '';
  position: absolute;
  /* The rightward bleed lies under the textarea, which paints on top, so caret
     taps are safe; the upward bleed loses to the z-raised suggestion strip. */
  top: -10px;
  bottom: -10px;
  left: -10px;
  right: -8px;
}
.send-btn {
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  padding: 0 var(--space-1);
  font-size: inherit;
  line-height: 1.4;
  /* Stays at the bottom as the textarea grows (#295). */
  align-self: flex-end;
}
.send-btn:hover:not(:disabled) {
  color: var(--fg);
}
.send-btn:disabled {
  opacity: 0.4;
  color: var(--fg-muted);
  cursor: default;
}
.file-hidden {
  display: none;
}
textarea {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  padding: 0;
  color: var(--composer-fg);
  font: inherit;
  line-height: 1.4;
  resize: none;
  overflow-y: auto;
  /* field-sizing grows the textarea in one layout pass, so the message list
     sees no transient height. min-height pins the empty size to one line: the
     rows="1" and content-derived heights can differ by ~1px. */
  field-sizing: content;
  min-height: 1.4em;
  max-height: calc(1.4em * 16);
}
textarea:focus {
  outline: none;
}
textarea::placeholder {
  color: var(--fg-muted);
  font-style: italic;
}
</style>
