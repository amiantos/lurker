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
    <!-- `:value` + `@input` rather than `v-model`, with compositionend/change
         as backstop copies of the same handler — the full rationale lives in
         the "IME composition" note in the script block. -->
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
    <!-- Matches what the server actually accepts (image + text). It only listed
         images, so a .txt — which the upload route has always taken, and which is
         the passthrough path — could not be picked at all: macOS greys out
         non-matching files, with no "All Files" escape. Widens further in #515. -->
    <input
      ref="fileInputEl"
      type="file"
      :accept="ACCEPTED_FILE_TYPES"
      class="file-hidden"
      @change="onFileSelected"
    />
    <!-- Shoot-now, from the attach menu on touch devices. A SECOND input rather
         than toggling `capture` on the one above: the attribute is read when the
         browser opens the picker, so flipping it per tap would race the click it
         is meant to configure. Its @change is the same handler — a captured photo
         is just a File. -->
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
    <!-- The nick / emoji suggestion strips and the mIRC colour picker render
         inside StatusBar (they overlay it visually) — see useComposerOverlay
         for the cross-component state contract. Only the desktop @-popup
         lives in the form, because it's a position:fixed popover anchored
         to the form rather than to StatusBar. -->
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
    <!-- `#channel` completion. Identical popover on desktop and mobile — there
         is no compact-strip variant for channels (issue #154). Independent of
         the nick picker; refreshPicker keeps the two from being open at once. -->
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
    <!-- Slash-command completion (#533): commands, then subcommands, options
         and named things. Nick and channel arguments use the two pickers above.
         It is also where the usage line shows when nothing else is up to carry
         it (#1369): open on `usageAlone`, with no rows. -->
    <CommandPicker
      ref="commandPickerEl"
      :open="commandPickerOpen || usageAlone"
      :rows="commandPickerRows"
      :anchor="formEl"
      :hint="usage"
      @select="onCommandPickerSelect"
      @close="onPickerDismissed(closeCommandPicker)"
    />
    <!-- Previous-input recall menu, opened by tapping the `>` prompt — the
         pointer path to history for mobile, where Up-arrow is unreachable
         (issue #204). Anchored to the form like the pickers above; `toggle-el`
         is the prompt button so its own taps don't double-dismiss. -->
    <HistoryPicker
      ref="historyPickerEl"
      :open="historyPickerOpen"
      :entries="historyEntries"
      :anchor="formEl"
      :toggle-el="promptBtnEl"
      @select="onHistorySelect"
      @close="closeHistoryPicker"
    />
    <!-- Desktop `:shortcode:` emoji panel (issue #348). The vertical-popover
         counterpart to the mobile emoji strip — refreshPicker opens this on
         desktop and the StatusBar strip on mobile. Opens on a bare `:` with a
         frequently-used set, then filters as you type. -->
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
import { formatSettingValue } from '../../lib/commands/settings.js';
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
import { bufferKey, useBuffersStore } from '../../stores/buffers.js';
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
import { useSettingsStore } from '../../stores/settings.js';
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
// The IRCv3 reply being composed in each buffer (#993), set by a line's Reply
// action and shown in the status bar. The next chat line sent consumes it.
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
// `#channel` picker — a sibling of the nick picker with the same local-state
// shape (open flag, query, replaced-token span). Like the nick picker it's a
// position:fixed popover anchored to the form, not a StatusBar overlay, so its
// state lives here rather than in useComposerOverlay.
const channelPickerOpen = ref(false);
const channelPickerQuery = ref('');
const channelPickerEl = ref<InstanceType<typeof ChannelPicker> | null>(null);
let channelPickerTokenStart = -1;
let channelPickerTokenEnd = -1;
// Previous-input recall menu (issue #204). Unlike the nick/channel pickers it
// isn't tied to a token under the cursor — it's a tap on the `>` prompt that
// lists the whole buffer history. `promptBtnEl` is that toggle, kept here so
// HistoryPicker can exclude it from its outside-tap dismissal.
const historyPickerOpen = ref(false);
const historyPickerEl = ref<InstanceType<typeof HistoryPicker> | null>(null);
const promptBtnEl = ref<HTMLElement | null>(null);
// Suggestion-strip and colour-picker visibility / contents live in
// useComposerOverlay so StatusBar can render them as overlays without prop
// drilling. Token-span book-keeping (which slice of the draft a pick
// replaces) stays here — it's pure MessageInput state.
const overlay = useComposerOverlay();
let stripTokenStart = -1;
let stripTokenEnd = -1;
// Slack-style `:shortcode:` emoji suggester. `emojiToken{Start,End}` mark
// the `:query` span in the draft that a pick or inline auto-convert
// replaces. The ~1,900-entry emoji table is a lazily-loaded chunk (see
// `loadEmoji`), so nothing here pulls it into the initial bundle.
let emojiTokenStart = -1;
let emojiTokenEnd = -1;
// Desktop `:` emoji picker (issue #348) — the vertical-popover counterpart to
// the mobile strip. Like the nick/channel pickers it's a position:fixed popover
// anchored to the form, so its open/query state lives here; the mobile strip
// keeps using the useComposerOverlay emoji state. refreshPicker routes to one or
// the other by platform, and both share the emojiToken{Start,End} span above.
const emojiPickerOpen = ref(false);
const emojiPickerQuery = ref('');
const emojiPickerEl = ref<InstanceType<typeof EmojiPicker> | null>(null);

// Slash-command completion (#533). `commandCtx` is set while a command's grammar
// is what opened a completion UI: the command picker itself, or the nick or
// channel picker standing in for it on a nick or channel argument. It is what
// tells those two that Enter may mean "send" (see commandEnterSends).
const commandPickerEl = ref<InstanceType<typeof CommandPicker> | null>(null);
const commandPickerOpen = ref(false);
const commandPickerRows = shallowRef<readonly Candidate[]>([]);
// The usage line (#1369): the command being typed, kept in view under whichever
// popover is open from its first argument to its last. `usageDismissedFor` is
// the verb it was dismissed on (Escape, a tap elsewhere); it stays away until
// the line is a different command, where the lists come back with the next key.
const usage = shallowRef<UsageHint | null>(null);
let usageDismissedFor: string | null = null;
let commandCtx: CompletionContext | null = null;
// The arrows moved the highlight since the token last changed: the row is then
// a choice, and Enter takes it whatever the typed text would do on its own.
let commandNavigated = false;
// One empty list for the closed picker, so closing it again changes nothing.
const NO_ROWS: readonly Candidate[] = Object.freeze([]);

const active = computed(() => networks.activeBuffer);

// The app-scoped system buffer (issue #355) has no network, so networks
// .activeBuffer reports null for it. It accepts slash commands, not chat, so it
// gets a local-only input ref rather than a server-synced per-buffer draft (no
// network to key a draft row to, and command typing needn't sync cross-device).
const isSystemBuffer = computed(() => networks.activeKey === SYSTEM_KEY);
const systemText = ref('');

// Input contents are server-side per-buffer drafts — switching channels swaps
// the input bar's body to that buffer's draft (or empty). Keystrokes reach the
// setter via syncModelFromDom, which records the optimistic local update and schedules
// a debounced WS flush; the typing-state side effects in onInput run here
// (not in a watch(text)) so remote `draft-updated` echoes from other tabs
// don't fire fake "active" typing notifications. The system buffer routes to
// its local ref instead.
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
// Firefox (desktop + mobile) doesn't support CSS `field-sizing: content` (#336),
// so the native content-driven grow leaves the composer stuck at rows="1". Wire
// a JS measure-and-set fallback ONLY where it's needed — Chrome/Safari keep the
// native single-pass path and register nothing, so there's no per-keystroke
// microtask on the browsers that don't need it.
const supportsFieldSizing =
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('field-sizing', 'content');

if (!supportsFieldSizing) {
  const autosizeInput = (): void => {
    const el = inputEl.value;
    if (!el) return;
    // Reset, then lock to the content height — done synchronously so the browser
    // never paints the transient one-row state. CSS max-height + overflow-y:auto
    // cap growth at 16 rows and scroll beyond it.
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };
  // Re-measure whenever the visible text changes — typing (via the `text` setter),
  // programmatic edits (history recall, send-clear), and buffer switches that
  // swap in a different draft (the getter changes without firing the setter).
  watch(text, () => nextTick(autosizeInput));
  onMounted(() => nextTick(autosizeInput));
}

const buffer = computed(() =>
  active.value ? buffers.byKey(`${active.value.networkId}::${active.value.target}`) : null,
);
// The active buffer's input history (chronological), surfaced to the `>` recall
// menu. `hasHistory` gates the prompt's tap affordance — no history, no button.
const historyEntries = computed(() =>
  active.value ? inputHistory.forBuffer(active.value.networkId, active.value.target) : [],
);
const hasHistory = computed(() => historyEntries.value.length > 0);
const ownNick = computed(() => {
  const a = active.value;
  if (!a) return '';
  return networks.states[a.networkId]?.nick || '';
});
const isServer = computed(() => active.value?.target?.startsWith(':server:'));
// Paused accounts are read-only — no buffer is sendable. The server also
// rejects any send that slips through, but gating here keeps the affordance
// honest (disabled composer, no optimistic bubble).
const isPaused = computed(() => auth.isPaused);
const sendable = computed(() => !!active.value && !isServer.value && !isPaused.value);
// `sendable` gates network sends (PRIVMSG, typing). The system buffer takes
// commands with no network, so it's never `sendable` — gate the composer's
// enabled state on this instead, which also lights up for the system buffer
// (unless the account is paused / read-only).
const canCompose = computed(() => sendable.value || (isSystemBuffer.value && !isPaused.value));
// #366: the Send button stays disabled until there's something to send — any
// non-whitespace in the composer (slash commands count). Mirrors submit()'s own
// `!raw.trim()` bail; canCompose gates buffer/pause state on top of this.
const hasComposerContent = computed(() => text.value.trim().length > 0);
const commands = useSlashCommands({
  isServer,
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
// "try /commands" is there to be discovered once (#1494): it shows until the
// account has run /commands, on any device, and never again. Only once the
// settings have landed, so someone who ran it long ago doesn't see the hint
// flash on every boot.
const commandsHint = computed(() =>
  settings.loaded && settings.effective(COMMANDS_SEEN_SETTING) !== true ? 'try /commands' : '',
);
const placeholder = computed(() => {
  if (isPaused.value) return 'Account paused — read only';
  if (isSystemBuffer.value) return commandsHint.value;
  const a = active.value;
  if (!a) return 'Select a buffer';
  // Mobile shows network/channel in the compact status bar now, so the
  // placeholder carries the self identity (nick + channel-prefix) instead, with
  // the away marker appended when set. User modes are dropped here to match the
  // compact status bar hiding channel modes on narrow screens; the desktop
  // prompt still renders them. Desktop has only the hint to show, since the
  // prompt already carries the identity there. The server buffer leads with
  // the hint on mobile too: it is exactly where someone goes looking for it.
  if (isMobile.value && !(isServer.value && commandsHint.value)) {
    const self = promptLabelNoModes.value;
    return awayLabel.value ? `${self} ${awayLabel.value}` : self;
  }
  return commandsHint.value;
});
// HTML attribute values for the system text features. spellcheck is the only
// one the browser parses as a boolean; the others take "on"/"off" or an enum.
// autocapitalize rides on input.autocorrect because Safari silently re-applies
// sentence-start capitalization whenever autocorrect is on, regardless of any
// autocapitalize="off" hint — so toggling autocorrect off has to kill both.
// The mobile-force override OR's in on touch breakpoints regardless of the
// desktop preference, so a user who keeps autocorrect off on their hardware
// keyboard can still get phone-typing assistance back.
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
// Prompt identity (nick + channel prefix, then user modes) and away marker —
// see useSelfLabel. The nick and the user-mode parens come back separately so
// the prompt can accent-colour the nick but mute the modes (issue #415). On
// mobile we don't render the prompt label inline here (the template gates it on
// !isMobile so the input row stays just `>` + composer); instead the modeless
// variant feeds the placeholder above, since the compact status bar now shows
// network/channel rather than the self identity.
const { promptLabelNoModes, promptModes, awayLabel } = useSelfLabel();
const { isMobile } = useViewport();

let typingState: string | null = null;
let lastActiveSentAt = 0;
let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
let typingTarget: { networkId: number; target: string } | null = null;

// Outgoing-split awareness. We estimate how many IRC lines the current input
// would split into and push that to the shared composing state so StatusBar
// can render the SPLIT/FLOOD indicator. `pendingSplitConfirm` is set the
// first time the user hits Send on a message that the gate rejects — a
// second press within the same draft proceeds. Editing the text clears it,
// so a fresh draft starts from a clean state.
let pendingSplitConfirm = false;

// Flood-confirmation modal. Opens when a Send hits the 3+ chunk gate; the
// user either uploads the body as a .txt (URL inserted into the input,
// replacing the typed message) or cancels to fall through to the existing
// send-again override flow on the next Send press.
const longMessageModalOpen = ref(false);
const longMessageContent = ref('');
const longMessageChunks = ref(0);
// Whether the flooding draft will go as draft/multiline batches (messages) vs
// raw wire lines — flips the modal's wording. (#381)
const longMessageMultiline = ref(false);
const longMessageUploading = ref(false);

// The /shrug payload (#532). The backslash is literal — Lurker's inline
// formatting is IRC control codes (\x02, \x1D…), not markdown, so nothing tries
// to read `\_` as an escape. Shared by the send path and the split estimator so
// the "will split into N lines" count is measured against the exact bytes that
// go on the wire.
const SHRUG = '¯\\_(ツ)_/¯';
function shrugBody(text: string): string {
  const trimmed = text.trim();
  return trimmed ? `${trimmed} ${SHRUG}` : SHRUG;
}

/**
 * A slash command's user-authored body, on its way to a channel or DM (#652).
 *
 * `||spoiler||` used to be rewritten on the plain-send path only, so the same input produced a
 * click-to-reveal box when typed and literal pipes when sent through `/me`, `/msg`, `/notice` or
 * `/shrug`. Silent and non-recoverable: the spoiler is already on the wire before the user sees
 * it didn't work.
 *
 * ⚠⚠ Opt-in PER COMMAND, deliberately — never folded into `ackedSend`/`sendOrToast`. `/ns` and
 * `/cs` route a raw PRIVMSG to NickServ/ChanServ whose body is usually `identify <password>`;
 * rewriting bytes headed for an auth handshake is a bug, not a feature. Routing each chat command
 * through this helper is what keeps those untouched by construction rather than by a guard
 * somebody has to remember.
 *
 * ⚠ Only the PAYLOAD is rewritten. Every caller still hands the TYPED text to `toastSendFailure`
 * and to input history, so a failed send shows something the user can read and copy, and up-arrow
 * recalls `||…||` rather than raw control codes — the same split the plain path makes.
 *
 * ⚠ The SERVER does the rewriting now (#1610): a chat send carries the typed text and `markup`,
 * the level it asks the server to read (see `markupLevel`), and the server skips a services
 * target itself. This function is only the measure: what the text will come to on the wire, for
 * the split estimate and the flood gate. It is the server's own parser (shared/formatMarkup.ts).
 */
function chatBody(text: string, level: MarkupLevel = markupLevel.value): string {
  return outgoingMarkup(text, level, level === 'spoiler' ? [] : activeLiterals());
}
// The `text` and `markup` of a chat send's frame: the typed text and the ask.
// ⚠ A server that does not advertise `features.markup` ignores the field and
// would send `||secret||` in the clear, so for one of those (a rollback under a
// cached client) the text is rewritten here, as it always used to be.
function asked(
  text: string,
  level: MarkupLevel = markupLevel.value,
): { text: string; markup?: MarkupLevel } {
  return config.features.markup ? { text, markup: level } : { text: chatBody(text, level) };
}
// What an ordinary chat send asks the server to read: `||spoiler||` always, and typed formatting
// as input.auto_format says. /format asks for everything, /plain for spoilers alone.
const markupLevel = computed(() => autoMarkupLevel(settings.effective('input.auto_format')));
// The nicks in the buffer the composer is on, which typed formatting leaves alone. The server
// guards them from its own member list; this keeps the measure the same.
function activeLiterals(): string[] {
  const at = active.value;
  const members = at ? buffers.findByTarget(at.networkId, at.target)?.members : undefined;
  return markupLiterals((members ?? []).map((m) => m.nick));
}

// Strip a leading slash command (/me, /msg <who>) so chunk counting reflects
// what irc-framework actually has to encode. For /me the relevant bytes are
// the action body, not the slash-command prefix. For /msg the body goes to
// some other target, but the wire chunks are the same. Other slash commands
// (/raw, /join, etc.) don't pass through the splitter — return null to
// signal "no split risk".
// `target` is set where the command names its own (/msg); otherwise the body
// goes to the active buffer.
// `expanded`: `raw` is a command an alias came to, not to be expanded again.
function bodyForSplit(
  raw: string,
  expanded = false,
): { body: string; isAction: boolean; target?: string } {
  if (!raw) return { body: '', isAction: false };
  // // escape: `//foo` is a literal `/foo` message, not a command, so it does
  // pass through PRIVMSG and is subject to the splitter. Plain and //-escaped
  // messages also get the `||spoiler||` rewrite on send, so count the
  // post-rewrite bytes here or the split estimate drifts low.
  if (raw.startsWith('//')) return { body: chatBody(raw.slice(1)), isAction: false };
  if (raw[0] !== '/') return { body: chatBody(raw), isAction: false };
  // An alias (#276) is gated as what it sends. It can run several commands; the
  // one with the most to say stands for it, since each is its own message.
  if (!expanded && aliases.find(raw.split(/\s/, 1)[0])) {
    const at = active.value;
    const { lines } = resolveAliases(
      raw,
      aliases.aliases,
      aliasContext(at?.networkId ?? null, at?.target ?? ''),
    );
    // A /me that can't go out refuses the whole line, as it would typed alone.
    // Failing that, the command that splits into the most lines.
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
  // ⚠ Every branch below counts the POST-rewrite bytes, for the same reason the plain path above
  // does: the spoiler rewrite ADDS bytes (`\x0314,14` … `\x03`), so a message that fits before it
  // may not after, and counting the typed form drifts the estimate LOW.
  //
  // ⚠ …and each branch reproduces its command's own whitespace handling, because `computeChunks`
  // drives the outgoing-flood GATE, not just the indicator: bytes counted here that the send path
  // never puts on the wire can hard-block a message that would have gone out fine. /me needs
  // nothing for that — `\s*` above eats the leading run, and `chunksForLine` parks a TRAILING run
  // in `pendingWs` and never charges for it — so m[2] is counted as-is.
  if (cmd === 'me') return { body: chatBody(m[2]), isAction: true };
  // /shrug produces a real PRIVMSG body, so it carries the same split/flood risk
  // a plain message does — count the kaomoji too, since it's part of what goes on
  // the wire. Built by the same helper the send path uses so the estimate and the
  // payload can't drift.
  if (cmd === 'shrug') return { body: chatBody(shrugBody(m[2])), isAction: false };
  // /say is a plain message with a verb in front. The send path trims the text.
  if (cmd === 'say') return { body: chatBody(m[2].trim()), isAction: false };
  // /format and /plain are /say with the reading of typed formatting forced on, and off.
  if (cmd === 'format' || cmd === 'f')
    return { body: chatBody(m[2].trim(), 'all'), isAction: false };
  if (cmd === 'plain') return { body: chatBody(m[2].trim(), 'spoiler'), isAction: false };
  if (cmd === 'msg' || cmd === 'query') {
    // /msg <who> <body...> — drop the recipient nick from the body. Split-and-rejoin rather than
    // slicing at the first space, because that is exactly what the send path does:
    // `const [cmd, ...rest] = line.slice(1).split(/\s+/)`, then `msgParts.join(' ')`. That
    // collapses internal whitespace runs, so slicing counted bytes that never reach the wire.
    //
    // ⚠ NOT trimmed, unlike /me above. The send path doesn't trim either, and `split(/\s+/)` on
    // a trailing-space string yields a final empty element — so `/msg bob hi ` really does put
    // `hi ` on the wire. The estimator's job is to match the payload, not to tidy it.
    const words = m[2].split(/\s+/);
    return { body: chatBody(words.slice(1).join(' ')), isAction: false, target: words[0] };
  }
  return { body: '', isAction: false };
}

// The bytes one line to `target` carries on the active network: the budget the
// server will split by (#1043).
function lineBudget(target: string | undefined, action: boolean): number {
  const nid = active.value?.networkId;
  const net = nid == null ? null : networks.states[nid];
  return textBudgetFor(net, target ?? active.value?.target ?? '', action);
}

// `typedLines` is the body's own line count on the PRIVMSG path (0 for a /me,
// which never splits on newlines): when it matches `chunks`, every split is one
// the user typed, and the gate lets two of them go without asking (#1119).
function computeChunks(raw: string): { chunks: number; isAction: boolean; typedLines: number } {
  const { body, isAction, target } = bodyForSplit(raw);
  const bytes = lineBudget(target, isAction);
  const chunks = isAction ? chunkCountForAction(body, bytes) : chunkCountForSay(body, bytes);
  return { chunks, isAction, typedLines: isAction ? 0 : lineCountForSay(body) };
}

// What the send of `raw` is: `count` messages the channel sees, `isAction`
// for a /me, `multiline` when they go as draft/multiline batches (then
// `wireChunks` still carries the raw PRIVMSG estimate), and `typedLines`, the
// newline-separated lines the user typed — 0 on the multiline path, where the
// only split that asks is an invisible batch boundary. The ONE source for the
// StatusBar's chip (publishComposing) and the gate in submit(), so they can't
// disagree.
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

// Whether the active network advertised draft/multiline limits. Drives the
// multiline-aware split gating below. (#381)
function currentMultilineLimits(): MultilineLimits | null {
  const nid = active.value?.networkId;
  if (nid == null) return null;
  return networks.states[nid]?.multilineLimits ?? null;
}

// How many draft/multiline messages `raw` will become on this network: 0 when
// it won't be a multiline send (a command that isn't a PRIVMSG body, /me, one
// line that fits, or the network lacks the cap), 1 for a single batch, ≥2 for
// that many logical messages. The body and its destination are bodyForSplit's,
// the same as the SPLIT count's: a long /msg or /shrug is a `send` the server
// batches like a plain line. Mirrors the server partition in ircManager.send so
// the indicator and the upload-as-.txt gate count messages-the-channel-sees,
// not raw wire lines. (#381)
function multilineCountFor(raw: string): number {
  const { body, isAction, target } = bodyForSplit(raw);
  if (isAction || !body) return 0;
  return multilineMessageCount(body, currentMultilineLimits(), lineBudget(target, false));
}

// Recompute and broadcast the composing state (drives StatusBar). Single source
// for the live keystroke path and the bare buffer-switch so both stay in sync.
// On a multiline network `chunks` carries the batch (message) count and
// `multiline` is set; otherwise it's the legacy wire-PRIVMSG estimate.
function publishComposing(raw: string): void {
  const { count, isAction, multiline, typedLines } = splitPlan(raw);
  setComposingState({ chunks: count, isAction, multiline, typedLines });
}

function sendTyping(networkId: number, target: string, state: string): void {
  if (!settings.effective('chat.send_typing_notifications')) return;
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

// Tab completion session — null when no Tab cycle is active. Reset on any
// non-Tab keydown, blur, submit, or buffer change.
interface CompletionState {
  prefix: string;
  tail: string;
  // What follows the pick: addressSuffix() for a nick being addressed at line
  // start, ' ' for a channel committed out of the ChannelPicker, '' otherwise. Stored on
  // the session rather than re-derived on each cycle so every Tab reproduces
  // the same shape of insertion the first one made — the picker commits with a
  // trailing space, in-place completion doesn't, and a cycle seeded from the
  // picker has to keep the space it already put there.
  suffix: string;
  matches: string[];
  index: number;
  // Caret position after the last insertion, used to detect a session the user
  // has since abandoned: if the caret has moved somewhere we didn't put it
  // (a click, a tap), the prefix/tail offsets no longer describe the text and
  // the session must not be applied.
  caret: number;
}
let completion: CompletionState | null = null;
let cycling = false; // true while we're programmatically rewriting `text`

// ─── IME composition ────────────────────────────────────────────────────────
//
// The composer binds `:value` + `@input` instead of `v-model`, which is worth
// the explanation because v-model is otherwise the obvious choice.
//
// vModelText carries a `composing` flag, set between compositionstart and
// compositionend, and refuses to do anything while it is up: its input
// listener opens with `if (e.target.composing) return`, and its beforeUpdate
// hook bails the same way before it would write. On a desktop CJK IME that
// covers a candidate session; on an Android soft keyboard with suggestions on
// it covers *every word*, first letter to space. Firefox on Android composes
// the most aggressively of the mobile engines, which is where this surfaced —
// a user's `@ami` suggester sat frozen on the unfiltered list until they
// dismissed the keyboard, which committed the composition and delivered the
// whole word at once.
//
// The composer cannot live with either half of that. `text` is not merely
// what's on screen: the Send button's enabled state, what submit() puts on
// the wire, the SPLIT/FLOOD estimate, the typing indicator, the cross-device
// draft sync and the textarea's own auto-grow all hang off it. And the write
// half is worse than it looks — a draft cleared after a send, or swapped by a
// buffer switch, would not reach the textarea, leaving stale text on screen
// that the next keystroke would then adopt as the new draft.
//
// A plain `:value` binding has no such flag. patchDOMProp writes el.value
// whenever the model differs and skips when it doesn't, so normal typing
// leaves the caret alone while a genuine divergence (send-clear, buffer
// switch, a completion splice) still repaints. Paired with syncModelFromDom below,
// which assigns unconditionally, the model and the DOM track each other in
// both directions no matter what the IME is doing.
//
// The WRITE half of v-model's guard is re-established where the dangerous
// writes originate, not at the binding: while a composition is live the
// drafts store (composingKey, stores/drafts.ts) drops remote draft
// updates/seeds for that buffer and defers the debounce flush, so another
// device can't repaint the textarea under a live preedit and a mid-word
// pause can't persist raw preedit as the durable cross-device draft.
//
// Known tradeoff: a CJK IME's preedit now reaches the typing indicator, and
// clicking Send mid-composition ships the visible text, preedit included
// (the button's mousedown.prevent keeps focus, so no blur-commit runs
// first). Gating Send on the composition flag was considered and rejected:
// on an Android keyboard a composition is open for every word, so a
// refusing Send button would go dead for any message not ending in a space
// — the exact shape of #623, on the branch's own target platform. Desktop
// CJK users confirm with Enter (which IS gated) before reaching for the
// mouse; what-you-see-is-what-sends matches Discord/Slack. It self-corrects
// on commit and is much the lesser evil next to a Send button that stays
// disabled and a submit() that ships pre-composition text.

// Input history walking state. `historyIndex` is null when we're not in a
// recall walk; otherwise it points into the per-buffer history slice.
// `historyDraft` preserves whatever the user had typed before they hit Up,
// so Down past the newest restores the in-progress draft.
let historyIndex: number | null = null;
let historyDraft = '';
// The reply the draft had when the walk began: Down past the newest gives it
// back with the text.
let historyDraftReply: PendingReply | null = null;

function resetHistoryNav() {
  historyIndex = null;
  historyDraft = '';
  historyDraftReply = null;
}

// A recalled line comes back as it was sent: a reply with its reply, a plain
// line with none — even over a pending one, which would otherwise attach itself
// to whatever was recalled.
function recallEntry(networkId: number, target: string, index: number): void {
  setInputAndCaretEnd(inputHistory.forBuffer(networkId, target)[index]);
  setActiveReply(inputHistory.replyAt(networkId, target, index));
}

function setActiveReply(reply: PendingReply | null): void {
  const key = networks.activeKey;
  if (key) replies.set(key, reply);
}

function setInputAndCaretEnd(value: string): void {
  cycling = true;
  text.value = value;
  // Hold `cycling` across the watcher microtask so `onInput` sees it set and
  // skips the history-walk reset. Clearing it synchronously loses the walk
  // state on the very next Up/Down because Vue's `watch` runs after we return.
  queueMicrotask(() => {
    cycling = false;
    const el = inputEl.value;
    if (!el) return;
    const pos = text.value.length;
    el.setSelectionRange(pos, pos);
  });
}

// Walk input history. Called only after the browser's native arrow move left
// the caret unchanged (nothing above it for Up / below it for Down — see the
// arrow handling in onKeydown), so within a multi-line OR a soft-wrapped draft
// the arrows move the caret between rows first and only fall through to history
// at the true top/bottom (#367). No preventDefault: the native move already ran
// and didn't move the caret, so we just swap the draft.
function walkHistory(key: 'ArrowUp' | 'ArrowDown'): void {
  if (!active.value) return;
  const { networkId, target } = active.value;
  const list = inputHistory.forBuffer(networkId, target);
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
    recallEntry(networkId, target, historyIndex);
    return;
  }

  // ArrowDown
  if (historyIndex === null) return;
  if (historyIndex < list.length - 1) {
    historyIndex += 1;
    recallEntry(networkId, target, historyIndex);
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

// True when `before` (the text preceding a token) sits at the start of a
// logical line — nothing but whitespace since the last newline, or the very
// start of the input. Callers use this to detect a nick that's being
// *addressed* and so wants addressSuffix(). Shared by Tab-completion and both
// @-driven selectors so all three detect line starts identically, including
// on multi-line drafts; what each appends *off* a line start still differs
// (see the call sites).
function isAtLineStart(before: string): boolean {
  return /(^|\n)\s*$/.test(before);
}

// The punctuation a nick takes when it opens the line, per the setting. The
// value stores the mark alone and the space is always ours to add (see the
// registry entry), so "space only" is the empty string. Trailing whitespace is
// dropped rather than doubled: the description shows the form as `nick: `, and
// typing exactly that into the field is the natural mistake — and it lets
// `/set … " "` land on "space only" too.
function addressPunct(): string {
  return String(settings.effective('input.completion.nick_suffix')).trimEnd();
}

// What a nick takes when it opens the line — the addressing form. Read once
// when a session is seeded, never per cycle: the suffix rides on
// CompletionState so a setting change mid-walk can't change the shape of the
// insertion under the caret. Shared by Tab, the @ picker, the strip, and Reply
// (#835).
function addressSuffix(): string {
  return `${addressPunct()} `;
}

// Whether `draft` already opens by addressing `nick`, so Reply is idempotent.
// Not just the configured form: a draft can carry an older setting's form, or
// one another client wrote (iOS still says `nick: `, and drafts sync), so any
// run of punctuation after the nick counts — plus the configured mark
// verbatim, whatever it is. The bare `nick ` form only counts when it IS the
// configured form — otherwise a draft that merely opens with a nick that is
// also a word ("will you come?") would swallow the Reply. Under an empty
// setting that draft is indistinguishable from an addressed one, which is the
// ambiguity of the convention itself, not something to second-guess.
function isAddressedTo(draft: string, nick: string): boolean {
  return addressRegex(nick).test(draft);
}

// `draft` with the address isAddressedTo() recognizes taken off the front —
// what cancelling a reply (#993) undoes. Anything else in the draft stays.
function stripAddress(draft: string, nick: string): string {
  return draft.replace(addressRegex(nick), '');
}

// The one pattern both of the above use, so what counts as an address and what
// cancelling takes back can't drift apart. NOT_NICK_CHAR is shared with the
// reply display's stripReplyAddress (utils/replyText.ts).
function addressRegex(nick: string): RegExp {
  const punct = addressPunct();
  const marks = punct ? `(?:${escapeRegex(punct)}|${NOT_NICK_CHAR}+)` : `${NOT_NICK_CHAR}*`;
  return new RegExp(`^${escapeRegex(nick)}${marks}\\s`, 'iu');
}

// Hand the active buffer's pending reply to a send, clearing it. The caller
// puts it back (giveBackReply) when the send never left.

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

// The status bar's × and Escape: drop the pending reply, and take back the
// `nick: ` its Reply put in the draft (halloy does the same) — only if the Reply
// put it there; one the user typed stays.
function cancelReply(): void {
  const key = networks.activeKey;
  const reply = replies.forKey(key);
  if (!reply) return;
  replies.cancel(key);
  if (!reply.addressed) return;
  // From the answer, under any quote lines (#1119) — where Reply put it.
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

// Strip-flavored variant: caps at 30 chips and pre-computes the per-nick
// color so the StatusBar chip slot can stay declarative.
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

// Same recency ordering the ChannelPicker uses, so in-place Tab-completion and
// the popover can't disagree about which channel leads. The buffer you're in is
// rank 0, so `#`+Tab offers the current channel first (standard IRC behavior)
// and repeat-Tab walks back through recently-visited channels.
function buildChannelMatches(networkId: number, prefix: string): string[] {
  return buildChannelCandidates(buffers.forNetwork(networkId), prefix, (target) =>
    recentBuffers.rank(bufferKey(networkId, target)),
  );
}

function applyCompletion() {
  if (!completion || !completion.matches.length) return;
  const pick = completion.matches[completion.index];
  const suffix = completion.suffix;
  // Tab-completion owns the input now; any open @-picker or mobile suggestion
  // strip would be stale (cycling suppresses onInput → refreshPicker doesn't
  // fire, so they wouldn't close on their own).
  closePicker();
  closeStrip();
  closeChannelPicker();
  cycling = true;
  text.value = completion.prefix + pick + suffix + completion.tail;
  cycling = false;
  // Move caret to just after the inserted nick + suffix.
  const caret = completion.prefix.length + pick.length + suffix.length;
  // Set on the next tick so the `:value` patch has propagated.
  queueMicrotask(() => {
    const el = inputEl.value;
    if (!el) return;
    el.setSelectionRange(caret, caret);
    if (completion) completion.caret = caret;
    // Cycling skips onInput, and the pick may have moved on to the next argument.
    refreshUsage();
  });
}

// Commit a pick from one of the composer's selection UIs — the `@` nick picker,
// the `#` channel picker, the mobile nick strip — as a Tab-completion session
// rather than a one-shot insert, so a repeat Tab keeps cycling.
//
// Without the session a pick is a dead end: all three UIs close on select and
// their insertion ends in a space, so the next Tab finds no token under the
// caret (tokenAtCursor stops at whitespace) and returns early — Tab could never
// walk past the first match.
//
// The caller rebuilds `matches` from the same builder its own list came from, so
// the walk continues through exactly the list the user was just looking at —
// and without that UI's display cap (50 rows in the popovers, 30 in the strip),
// so a cycle can reach a candidate the list truncated.
// Named rather than positional: `start`/`end` and `pick`/`suffix` are adjacent
// same-typed arguments, so a transposition would typecheck cleanly and only
// show up as a garbled insertion at runtime.
function commitCompletion(opts: {
  // The span of `text` the pick replaces — the token under the cursor, sigil
  // included ('@ali', '#ap').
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
    // Fall back to the pick alone when it isn't in the rebuilt list (no network,
    // a member parting mid-keystroke): the insertion still lands, there's just
    // nothing to cycle through.
    matches: found === -1 ? [pick] : matches,
    index: found === -1 ? 0 : found,
    caret: 0,
  };
  // A pointer-selected row leaves focus on the popover/strip. applyCompletion
  // only sets the caret, so take focus back first or setSelectionRange lands on
  // a textarea the user isn't in.
  inputEl.value?.focus();
  applyCompletion(); // inserts, closes the open UIs, parks the caret
}

function resetCompletion() {
  completion = null;
}

function onBlur() {
  resetCompletion();
  // Dismiss the emoji suggester on focus loss so it doesn't linger over the
  // StatusBar — picking a chip keeps focus (mousedown.prevent) so this never
  // races a selection.
  closeEmojiStrip();
  closeEmojiPicker();
  // Losing focus ends any IME composition (the engine commits or cancels) —
  // release the drafts store's composition write-guard before flushing.
  drafts.endComposition();
  // Force the active buffer's draft to the server now rather than waiting on
  // the debounce timer — covers refocus into a different tab or mobile
  // app-switch without losing the in-progress text.
  if (active.value) drafts.flushBuffer(active.value.networkId, active.value.target);
}

// mIRC formatting control bytes. These are real bytes on the wire — irc-framework
// passes the message text through verbatim, so anything we insert here is what
// remote clients see (and what splitTextByTokens in nickColor.js parses back out
// for local echo). The chunk-count gate in messageSplit.js counts bytes via
// TextEncoder, so each control char correctly contributes one byte to the
// SPLIT/FLOOD estimate.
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

// Wrap the current selection with `opening`…`closing`, or insert `opening`
// alone at the caret if nothing is selected (mIRC-style: a bare toggle code
// flips state for whatever follows). Routes the new value through the same
// cycling guard that nick completion uses so onInput doesn't reset history
// nav or fire a typing notification mid-write.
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
  // Selection-aware caret restore: with a selection, re-select the wrapped
  // body so the user can keep applying combinations (bold + italic + colour)
  // without re-highlighting. With no selection, drop the caret just after
  // the inserted code so they can type styled text.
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

// A style from the picker's row or a shortcut. Every style is a toggle code, so
// the same byte opens and closes the run. The picker stays open: a style is
// one tap, and the next one (or a colour) usually follows it.
function onApplyStyle(style: FormatStyle): void {
  const code = FMT_STYLE[style];
  // ⚠ A style button worked from the keyboard keeps the focus: the picker is
  // still open, and with the focus back in the textarea the next Enter would
  // send the message instead of pressing the next style. A mouse or touch
  // press never takes the focus (mousedown.prevent), so it stays in the text.
  const inPicker = !!document.activeElement?.closest('.mirc-picker');
  wrapOrInsertFormatting(code, code, !inPicker);
}

function onApplyColor(fg: string | null, bg: string | null): void {
  // `fg`/`bg` are 2-digit codes ("00".."15") staged in the picker, either of
  // which may be null. Build one \x03 code from them: with both set the text
  // keeps the chosen foreground over the chosen background; a background-only
  // pick emits foreground 99 (mIRC "default") so just the background fills in.
  let opening: string;
  if (fg && bg) opening = `${FMT_COLOR}${fg},${bg}`;
  else if (fg) opening = FMT_COLOR + fg;
  else opening = `${FMT_COLOR}99,${bg}`;
  wrapOrInsertFormatting(opening, FMT_COLOR);
  closeColorPicker();
}

function onPickReset() {
  // \x0F resets every active toggle at once. Useful as the closing marker for
  // a multi-format run, or as a one-shot "go back to default" mid-message.
  // Treated as a single insert (no closing pair) regardless of selection.
  wrapOrInsertFormatting(FMT_RESET, '');
  closeColorPicker();
}

// Soft-wrapped composer treated as a paragraph editor — see the Home/End block
// in onKeydown (issue #234). Pure string math: the logical line is the run of
// text between newlines surrounding `pos`.
function logicalLineStart(value: string, pos: number): number {
  // lastIndexOf with fromIndex -1 (pos === 0) returns -1, so this lands on 0.
  return value.lastIndexOf('\n', pos - 1) + 1;
}
function logicalLineEnd(value: string, pos: number): number {
  const nl = value.indexOf('\n', pos);
  return nl === -1 ? value.length : nl;
}

// Detection mirrors KeyboardHelpModal.vue — used to gate the Cmd+←/→ caret keys
// to macOS so we don't hijack Super/Win+Arrow on other platforms.
const isMac =
  typeof navigator !== 'undefined' &&
  /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');

function onKeydown(e: KeyboardEvent): void {
  // ONE composition gate for the whole handler, where ten scattered per-branch
  // `!e.isComposing` checks used to live (and two branches — Cmd+B/I/U and
  // Escape-closes-color-picker — had predictably been missed). While an IME
  // composition is live, every key belongs to the IME: arrows/Tab/Enter drive
  // its candidate window, Escape cancels its preedit — nothing here should
  // act. isImeKey also covers keyCode 229, for Safari's confirm-Enter arriving
  // after compositionend; it is shared with the other fields that had to stop
  // acting on the IME's keys once their model went live (#622), so the rule is
  // stated once.
  //
  // Tab still preventDefaults on the way out: the IME has already consumed the
  // key, and letting the default through would walk focus out of the composer
  // onto Send — which on Firefox/Gboard Android, where a composition is open
  // for every word, would be the *only* thing Tab ever did.
  if (isImeKey(e)) {
    if (e.key === 'Tab') e.preventDefault();
    return;
  }
  // Formatting shortcuts (see formatShortcut). preventDefault stops the browser
  // from owning Cmd+B for "bookmarks bar"; stopPropagation keeps the global
  // shortcut handler in useKeyboardShortcuts.js from seeing keys that map to
  // app-level actions when focus is in the input. Bare letters fall through
  // so the user can still type a literal 'b'.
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
  // While the desktop @-nick picker is open with candidates it owns the
  // navigation keys: arrows move the highlight, Tab or Enter confirm it. This
  // runs ahead of the history-nav, Tab-completion, and Enter-submit handlers
  // below so they don't double-fire. Enter accepts the highlighted nick here
  // (issue #221): typing `@` is an explicit "I'm completing a nick" signal, so
  // unlike the prefix-less nick strip further down, Enter-to-accept is
  // unambiguous — matching Slack/Discord. Shift+Enter still inserts a newline.
  // Escape is left to NickPicker's own document listener. Gated on
  // hasCandidates() so a no-match token like `@zzz` lets Enter/Tab fall through
  // to send / word completion. Skipped entirely during an IME composition so
  // the same arrows/Tab/Enter stay free to drive the IME's candidate window.
  // The picker is desktop-only — the mobile suggestion strip never opens it.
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
  // The `#`-channel picker mirrors the nick picker above: while open with
  // candidates it owns arrows (move highlight) and Tab/Enter (confirm), and
  // Escape is left to ChannelPicker's own document listener. `#` is an explicit
  // prefix, so Enter accepts here too (issue #221); Shift+Enter still newlines.
  // Gated on hasCandidates() so a no-match `#zzz` lets Enter/Tab fall through to
  // send / in-place completion below. refreshPicker keeps this and the nick
  // picker from being open at once, so the two blocks can't both fire.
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
  // The command picker (#533) owns the same keys the same way, with one
  // difference in Enter. `/` is an explicit prefix, like `@` and `#`, so Enter
  // accepts the highlighted row; but a command line is also something you send,
  // so once what's typed stands on its own (`/away`, `/dcc list`) Enter sends
  // it. While a command's argument is what opened the two pickers above, Enter
  // sends there too, unless the arrows chose a row. Tab always accepts.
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
  // The mobile/compact nick strip owns navigation keys while open with
  // candidates. All four arrows cycle the highlight (Down/Right next, Up/Left
  // previous), Tab confirms the active chip, Escape closes the strip.
  // refreshPicker ensures the strip and the @-picker are never open at once,
  // so the two blocks can't both fire. Tab here intentionally confirms the
  // highlighted chip rather than falling through to in-place Tab-completion —
  // the strip is the primary completion UI when it's up.
  //
  // Unlike the @/#/: suggesters above and below, Enter is deliberately NOT an
  // accept key here — it always sends (tap a chip or press Tab to accept).
  // This strip is prefix-less: it pops up on any plain word that matches a
  // nick while you type an ordinary message, so a key that means "send" must
  // not quietly mean "complete" (issue #221).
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
  // The emoji suggester owns the navigation keys while it's open with
  // candidates — all four arrows cycle the highlight (Down/Right step toward
  // the next chip, Up/Left toward the previous), Tab or Enter confirm, Escape
  // closes. Runs ahead of the history-nav and Enter-submit handlers so they
  // don't double-fire. `:shortcode` is an explicit prefix, so Enter accepts the
  // highlighted emoji here (issue #221), matching Slack/Discord; Shift+Enter
  // still newlines, and the hasEmojiCandidates() gate lets a no-match `:zz`
  // fall through to send. Hijacking Left/Right means the caret can't move
  // inside the shortcode while the strip is up — acceptable, since the caret
  // sits at the end of the `:query` anyway and Escape frees it. Bare arrows
  // only: modifier+arrow still does its normal caret jump / buffer-nav. Skipped
  // during an IME composition. The emoji strip and the nick picker are never
  // open at once (refreshPicker closes one before opening the other), so the
  // two blocks can't both fire.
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
  // Desktop emoji picker (issue #348): while open with candidates it owns the
  // nav keys — arrows move the highlight, Tab/Enter confirm; Escape is left to
  // the popover's own document listener. Mobile uses the emoji-strip block
  // above instead (the two are never open at once). Shift+Enter still newlines.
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
  // The previous-input recall menu (the `>` prompt's popover) owns the nav keys
  // while it's open with entries: arrows move the highlighted line, Tab or Enter
  // recall it into the composer, Escape is left to the popover's own document
  // listener. This runs ahead of the inline Up/Down history walk and Enter-
  // submit below, so an open menu takes precedence over walking history in
  // place. Gated on hasCandidates() like the nick/channel pickers; skipped
  // mid-IME. Shift+Enter still newlines.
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
  // Escape drops a pending reply (#993), once nothing above has claimed it.
  // The pickers close themselves from their own document listeners, which run
  // after this one — so while one is open, the Escape is theirs.
  if (
    e.key === 'Escape' &&
    !e.shiftKey &&
    replies.forKey(networks.activeKey) &&
    !(pickerOpen.value && (!commandCtx || nickPickerEl.value?.hasCandidates())) &&
    !(channelPickerOpen.value && (!commandCtx || channelPickerEl.value?.hasCandidates())) &&
    !commandPickerOpen.value &&
    !emojiPickerOpen.value &&
    !historyPickerOpen.value &&
    // The usage line keeps a popover up with nothing listed, and that is a
    // thing to dismiss too.
    !(usage.value && (pickerOpen.value || channelPickerOpen.value || usageAlone.value))
  ) {
    e.preventDefault();
    cancelReply();
    return;
  }
  if (e.key === 'Enter') {
    // Textareas don't submit forms on Enter, so we trigger submission here.
    // Shift+Enter falls through to the default newline insert; the top-of-
    // handler composition gate keeps an IME-confirming Enter from sending.
    // The fire-and-forget on submit() is intentional; it owns its own error
    // handling and the sync handler shouldn't await.
    if (e.shiftKey) return;
    e.preventDefault();
    submit();
    return;
  }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    // Bare arrows only — Alt+Arrow is buffer navigation (useKeyboardShortcuts),
    // and Shift+Arrow extends the selection; neither should hijack history.
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const el = inputEl.value;
    // Only consider history with a collapsed caret (no selection). Don't
    // preventDefault — let the browser move the caret natively first. That
    // handles soft-wrapped rows AND \n lines correctly, with no fragile mirror
    // measurement. On the next frame, if the caret didn't move (nothing above it
    // for Up / below it for Down), walk input history (#367).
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
  // Home / End — and the macOS Cmd+←/→ equivalents — jump the caret to the
  // logical-line edge (text between newlines), not the visual wrap row the
  // browser picks by default. A chat message is the unit of thought, so landing
  // at the start/end of *your line* beats landing at an incidental soft-wrap
  // (issue #234). The two only differ when one logical line wraps; short
  // messages are unaffected. Shift extends from the existing anchor. Mac-gated
  // for the Cmd variant so we don't grab Super/Win+Arrow. Only *bare* Home/End
  // are remapped (Shift still extends) — Ctrl/Alt/Meta+Home/End stay native so
  // Ctrl+Home/End still jumps to the document ends on Windows/Linux, alongside
  // Cmd+↑/↓ (whole draft) and Option/Ctrl+arrows (word / emacs). Skipped mid-IME
  // so the keys keep driving the candidate window.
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
      // Caret moved — drop any in-progress Tab-completion cycle.
      if (completion) resetCompletion();
      const toStart = e.key === 'Home' || e.key === 'ArrowLeft';
      const value = el.value;
      const dir = el.selectionDirection;
      const selStart = el.selectionStart ?? 0;
      const selEnd = el.selectionEnd ?? 0;
      // The edge that moves is the active one; for a collapsed caret both ends
      // coincide. selectionDirection is 'backward' only after a leftward grow.
      const activeEdge = dir === 'backward' ? selStart : selEnd;
      const target = toStart
        ? logicalLineStart(value, activeEdge)
        : logicalLineEnd(value, activeEdge);
      if (e.shiftKey) {
        // Extend: pin the non-active anchor, move the active edge to target —
        // flipping direction if the active edge crosses the anchor.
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

  // A live session cycles — but only if the caret is still where the last
  // insertion left it. A click or tap inside the textarea moves the caret
  // without any keydown we'd see, which would leave prefix/tail pointing at
  // offsets that no longer describe the text; applying the session then would
  // rewrite the wrong span. Drop it and start a fresh completion from whatever
  // token is under the cursor now.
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

  // ⚠ `#`-only on purpose (#724): this asks what SIGIL the user typed, not whether a target is
  // a channel. Tab after `&loc` completes nicks, which is the lesser evil — widening it would
  // make a leading `+` or `!` in ordinary prose start completing channel names.
  const isChannel = token.startsWith('#');
  // Strip the sigil off both forms. '#' is part of a channel name so it stays in
  // the *result*, but neither sigil belongs in the *prefix* we match on: asking
  // buildNickCandidates for nicks starting with '@' matches nothing, which is
  // how `@ali`+Tab used to silently do nothing once the picker had been
  // dismissed with Escape (the picker owns Tab only while it's open).
  const stripped = isChannel || token.startsWith('@') ? token.slice(1) : token;
  const matches = isChannel
    ? buildChannelMatches(networkId, token)
    : buildNickMatches(buf, networkId, stripped);
  if (!matches.length) return;

  const prefix = value.slice(0, start);
  const tail = value.slice(end);
  // A nick at line start is being *addressed* and wants the addressing suffix.
  // Channels never take one — the '#' is already part of the name.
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

// Also drops `commandCtx`, so closing the nick or channel picker (which is how
// every teardown path in this file closes "the pickers") ends a command
// completion whichever of the three was showing it.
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

// Runs on every edit and on every caret move (keyup, a click), since the caret
// alone says which argument is marked. Only where commands complete at all.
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

// The line under it is gone or is not the user's typing any more (sent, another
// buffer). The next keystroke looks again.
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

// A popover's own `close`: Escape, or a tap outside it. That is the user
// putting the usage line away as well as the list.
function onPickerDismissed(close: () => void): void {
  if (usage.value) {
    usageDismissedFor = usageVerb(text.value);
    usage.value = null;
  }
  close();
}

// The lists a command's grammar can name that only this component can read.
// Nicks and channels are absent on purpose: those slots open their own pickers.
function liveCandidates(kind: LiveKind, query: string, preceding: readonly string[]): Candidate[] {
  // A value that holds spaces keeps the one a pick left after it.
  const q = query.trimEnd().toLowerCase();
  const named = (names: readonly string[]): Candidate[] =>
    names.filter((n) => n.toLowerCase().startsWith(q)).map((value) => ({ value, kind }));
  switch (kind) {
    case 'setting': {
      // Keys are dotted paths, so a word from the middle (`compact`) has to find
      // its key too. Prefix matches lead.
      const exposed = REGISTRY.filter(settingExposed);
      const row = (o: SettingOption): Candidate => ({
        value: o.key,
        detail: formatSettingValue(o, settings.effective(o.key)),
        kind,
      });
      return [
        ...exposed.filter((o) => o.key.startsWith(q)),
        ...exposed.filter((o) => !o.key.startsWith(q) && o.key.includes(q)),
      ].map(row);
    }
    case 'settingValue': {
      const opt = lookupSetting(preceding[0] ?? '');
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

// Open whichever UI completes the token under the caret of a slash-command
// line. False when there is nothing to complete there, and refreshPicker
// carries on as it would for any other text, so `/me @al` still finds a nick.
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
    // The `@` is tolerated as muscle memory, as it is on the strip.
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

// A slot that can only be a nick or a channel belongs to the picker that
// already lists those. Which of the two is the grammar's call (`/invite` takes
// either first), not the sigil's: `/join &lo` is a channel.
function ownPickerFor(ctx: CompletionContext): 'nick' | 'channel' | null {
  if (ctx.type !== 'argument') return null;
  if (ctx.kind !== 'nick' && ctx.kind !== 'channel') return null;
  const only = ctx.slots.every(
    (sl) => sl.type === 'live' && (sl.kind === 'nick' || sl.kind === 'channel'),
  );
  if (!only) return null;
  // A target is often either (`/notice #chan`, `/ignore #chan`), and what was
  // typed says which.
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

// Whether Enter should send the line rather than accept the highlighted row,
// while a command completion is showing. A row the arrows chose is accepted.
// Otherwise the command picker sends when what's typed already stands (`/away`,
// `/dcc list`, or an argument not started: `/part ` + Enter parts), and a nick
// or channel argument always sends: the lists hold who is here and where you
// are, not everyone `/msg` can reach or every channel `/join` can name.
// Tab always accepts.
function commandEnterSends(): boolean {
  const ctx = commandCtx;
  if (!ctx) return false;
  if (commandNavigated) return false;
  if (commandPickerOpen.value) return isComplete(ctx, commandPickerRows.value);
  return true;
}

// The picks that lead somewhere: after a command, a subcommand or a setting
// key, the next slot has its own list (`/jo` + Tab lands on `/join ` with the
// channels up). A value ends its slot, and a repeat Tab cycles it instead.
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

// Open/refresh the emoji suggester for the shortcode under the caret. Async
// because the emoji table is a lazily-loaded chunk; the candidate set is
// re-derived from live text once it resolves, so a fast typist (or an
// out-of-order resolve) still ends up showing the current query's matches.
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

// Replace the `:query` token with the picked emoji. No trailing space — emoji
// often run together, and the typed-out auto-convert path can't add one
// either, so the two stay consistent.
function onEmojiSelect(item: EmojiMatch): void {
  const value = text.value;
  // Re-validate the captured span still holds an in-progress shortcode before
  // splicing — the draft could have shifted since the strip opened (edits
  // re-sync the span via refreshPicker, but the async strip refresh leaves a
  // brief window). Mirrors the re-check maybeConvertShortcode already does;
  // on a mismatch, no-op rather than splice blind into the wrong span.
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

// Inline `:shortcode:` → emoji, fired from onInput when the user types the
// closing `:` of a known shortcode. Async for the same lazy-chunk reason as
// showEmojiStrip; the match is re-validated against live text before the
// rewrite, in case the draft moved on while the chunk loaded.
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

  // A slash-command line asks the command's grammar first (#533). Where the
  // grammar has nothing to say (free text, an unknown verb) the rest of this
  // function runs as it would for any message.
  if (refreshCommandCompletion(value, cursor)) return;

  // An in-progress `:shortcode:` owns the suggester slot — it isn't a nick
  // token, and both emoji UIs and the nick picker/strip share one slot over the
  // StatusBar. Both the desktop EmojiPicker (issue #348) and the mobile strip
  // wait for a 2+ character query before opening, so a lone `:` or a one-char
  // emoticon like `:D` / `:P` never pops the suggester — and Enter never
  // silently swaps it for an emoji (issue #402).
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

  // `#channel` token → the channel picker, on every platform (no compact-strip
  // variant; see issue #154). It's a standalone popover, so the nick picker
  // and both StatusBar strips close while it's up. Opens as soon as `#` is
  // typed so you get the full joined-channel list; the picker self-hides when
  // nothing matches (its v-if gates on candidate count), so a stray `#5` or a
  // channel you're not in just shows no popover.
  // ⚠ `#`-only on purpose (#724): the picker trigger is a typed character, not a classification.
  // Opening it on `+` or `!` would pop a channel popover mid-sentence.
  if (token.startsWith('#')) {
    closePicker();
    closeStrip();
    channelPickerOpen.value = true;
    channelPickerQuery.value = token;
    channelPickerTokenStart = start;
    channelPickerTokenEnd = end;
    return;
  }
  // Any other token means a channel isn't being edited — tear down a picker the
  // previous keystroke may have opened before routing to the nick UIs below.
  closeChannelPicker();

  // Slash commands never trigger nick completion in either UI.
  if (token.startsWith('/')) {
    closePicker();
    closeStrip();
    return;
  }

  // Both UIs are concurrent wherever the strip is enabled — `@`-prefix is the
  // explicit opt-in to the vertical picker, anything else routes to the
  // horizontal strip. Mobile always has the strip; desktop opts in via the
  // setting. With the setting off on desktop there is no strip, so non-`@`
  // tokens get no completion UI and `@`-tokens still drive the picker.
  const stripEnabled = isMobile.value || !!settings.effective('input.suggestion_strip_on_desktop');
  const useStrip = stripEnabled && !token.startsWith('@');

  if (useStrip) {
    // On mobile both UIs are live, so dropping the `@` (which switched us
    // from the picker branch to here) needs to actively close the picker
    // — the picker branch below never runs to do it for us.
    if (pickerOpen.value) closePicker();
    // Strip replaces the @-popup with an always-on suggestion row.
    // Leading '@' is tolerated as muscle-memory but stripped from the query
    // so the prefix matches plain typing. Min length 2 keeps the strip from
    // flashing on every single-letter word.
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
  // Symmetric mobile case — typing `@` after a bare prefix should close the
  // strip the previous keystroke opened.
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
  // A nick at the start of a line is being addressed → addressSuffix();
  // mid-sentence gets a bare space. Identical to the mobile strip
  // (onStripSelect). In-place Tab-completion shares the isAtLineStart() check
  // but appends nothing mid-sentence — which is exactly why the suffix rides on
  // the session instead of being re-derived on each cycle: a walk seeded from
  // here has to keep reproducing the space the picker already inserted.
  const suffix = isAtLineStart(text.value.slice(0, pickerTokenStart)) ? addressSuffix() : ' ';
  // pickerQuery is the token minus its '@' — the bare prefix buildNickMatches
  // expects. Read before commitCompletion, which closes the picker and clears it.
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
  // Channels just get a trailing space — there's no "addressing" form like
  // nicks' addressSuffix(), and the '#' is already part of the inserted name. The sent
  // `#channel` renders as a clickable join link for the recipient
  // (RenderSegments → openChannel), which is the whole point (issue #154).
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
  // A nick at the start of a line is being addressed → addressSuffix();
  // mid-sentence gets a bare space (what the old @-menu was missing — task
  // #198). Shares isAtLineStart() with Tab-completion and the desktop picker.
  const draft = text.value;
  const suffix = isAtLineStart(draft.slice(0, stripTokenStart)) ? addressSuffix() : ' ';
  // The strip is prefix-less: its token is the bare word under the cursor, which
  // is already the prefix buildNickMatches wants (no '@' to strip).
  const token = draft.slice(stripTokenStart, stripTokenEnd);
  commitCompletion({
    start: stripTokenStart,
    end: stripTokenEnd,
    pick: nick,
    suffix,
    matches: buf && networkId != null ? buildNickMatches(buf, networkId, token) : [],
  });
}

// Reply action from the message list's action bar: prepend the addressing form
// (`nick: ` under the default suffix) to the current draft, unless it's already
// addressed to them, and focus the composer. Mirrors the history-recall focus
// dance — setInputAndCaretEnd owns
// the `cycling` guard, and the focus()-in-a-microtask matches onHistorySelect
// so iOS raises the keyboard from the originating tap.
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

// A Reply under a quote (#1119) is its plain-text half only — the `nick: `. A
// send carries one reply tag, and on a network without draft/multiline it
// rides the first wire line, which would be the quote; so the pending reply
// goes, and the address stays as one the user typed. Quote on a pending Reply
// is the same rule the other way round (quoteIntoDraft).
function dropReplyUnderQuote(): void {
  if (splitQuoteBlock(text.value).quotes) replies.cancel(networks.activeKey);
}

// Quote (#1119): the `> <nick> text` line goes above the answer, on its own
// line, and the caret lands at the end — under it, where the answer goes. A
// second Quote goes under the first, in the order they were quoted (three
// lines meet the FLOOD modal like any three). An empty draft ends up as the
// quote plus a newline, so the SPLIT chip says what the send will be before a
// word is typed. The line is clipped to one wire line (lineBudget), measured
// as it will go out (chatBody), or the quote alone would split.
//
// Quote and Reply don't mix: a send carries one reply tag, and on a network
// without draft/multiline it would ride the first wire line — the quote. So a
// pending Reply goes, with the `nick: ` it put in the draft (cancelReply);
// dropReplyUnderQuote is the same rule for a Reply that comes second.
function quoteIntoDraft(source: QuoteSource): void {
  if (!active.value || !source.nick) return;
  // A /command in the draft would go out as channel text once a line sat
  // above it — `/msg bob …` included. Say so instead.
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
  // A Reply click bypasses the keystroke handlers that normally clear these,
  // and setInputAndCaretEnd suppresses onInput (its `cycling` guard) — so clear
  // them here or a stale Tab-completion / Up-Down history walk would act on the
  // old text afterward. Same reset onHistorySelect does for the same reason.
  resetCompletion();
  resetHistoryNav();
  setInputAndCaretEnd(draft);
  queueMicrotask(() => inputEl.value?.focus());
}

// Tap on the `>` prompt: toggle the recall menu. Opening it closes the other
// suggesters so only one overlay is ever up (mirrors how they close each
// other). Gated on history existing — the prompt button only renders when
// `hasHistory`, but guard anyway in case the list emptied between render and tap.
function toggleHistory(): void {
  if (historyPickerOpen.value) {
    closeHistoryPicker();
    return;
  }
  if (!hasHistory.value) return;
  closePicker();
  closeStrip();
  closeChannelPicker();
  closeEmojiStrip();
  closeEmojiPicker();
  closeColorPicker();
  historyPickerOpen.value = true;
}

// Pick a row: replace the composer outright and drop the caret at the end —
// identical to an Up-arrow recall (reuses setInputAndCaretEnd). The current
// draft is discarded, not stashed; the menu is a deliberate "jump to this past
// line", not a reversible walk. `cycling` inside setInputAndCaretEnd keeps the
// resulting onInput from firing a typing notification or resetting state.
function onHistorySelect(entry: string, index: number): void {
  closeHistoryPicker();
  // The menu opens on a tap, bypassing the keystroke handlers that normally
  // clear these — so a pick can land on top of a live Tab-completion session
  // or an in-progress Up/Down walk. setInputAndCaretEnd suppresses onInput
  // (its cycling guard), so clear them here or they'd act on the old text:
  // Tab would keep cycling a stale completion, Down would restore a stale draft.
  resetCompletion();
  resetHistoryNav();
  setInputAndCaretEnd(entry);
  // With the reply it went out as, as an Up-arrow recall does.
  const a = active.value;
  if (a) setActiveReply(inputHistory.replyAt(a.networkId, a.target, index));
  queueMicrotask(() => inputEl.value?.focus());
}

// The DOM→model half of the binding (see the IME composition note further up
// for why this replaces v-model, and why compositionend/change re-run it as
// backstops). The equality check is a redundancy skip, not a correctness gate:
// an event reporting the value the model already holds has nothing to update,
// and running the pipeline for it would fire a typing notification and a draft
// flush for a no-op edit.
function syncModelFromDom() {
  const el = inputEl.value;
  if (!el || el.value === text.value) return;
  text.value = el.value;
}

// Composition lifecycle → the drafts store's write-guard (see the IME note):
// while a composition is live in a real buffer, the store drops remote draft
// updates/seeds for it and defers the debounce flush. endComposition clears
// whichever buffer was marked, so blur and buffer-switch calling it too means
// a missed compositionend can never suppress remote updates indefinitely.
function onCompositionStart() {
  const a = active.value;
  if (a && !isSystemBuffer.value) drafts.beginComposition(a.networkId, a.target);
}

function onCompositionEnd() {
  drafts.endComposition();
  syncModelFromDom();
}

function onInput() {
  // These two run AHEAD of the `cycling` guard: they're facts about the text
  // itself, not about who wrote it, so they have to hold for programmatic
  // rewrites (history recall, completion, emoji/URL insert) too.
  //
  // Any change to the body invalidates the "second press confirms" override —
  // otherwise the user could be holding a flood-confirm token from an entirely
  // different draft. That was live: setInputAndCaretEnd holds `cycling` across
  // a microtask, so recalling a long line from history after a confirm-armed
  // Send used to send it with no gate at all. Cheap to clear unconditionally.
  pendingSplitConfirm = false;
  // Republish composing state on every change so StatusBar's SPLIT/FLOOD
  // indicator stays live — a recalled line has to re-estimate too. We do this
  // even on :server: buffers and slash commands (computeChunks handles both —
  // most return 0 chunks).
  publishComposing(text.value);
  if (cycling) return;
  // User edited the recalled line — exit walk mode but keep what they typed.
  // Done before the sendable gate so this still fires on :server: buffers
  // where `/raw` history is just as relevant.
  if (historyIndex !== null) resetHistoryNav();
  // Same rationale: a keystroke dismisses the tap-opened recall menu, and it
  // must fire before the sendable gate so it also closes on :server: buffers
  // (editable but not "sendable"), where the menu can be open over /raw history.
  closeHistoryPicker();
  if ((isSystemBuffer.value || isServer.value) && !isPaused.value) {
    // The system buffer and a server buffer take slash commands and no chat:
    // no nicks to complete, no typing state. They get command completion and
    // nothing else from here down.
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
  // Inline-convert a just-completed `:shortcode:`, then refresh the suggester
  // for whatever shortcode (if any) is still in progress at the caret.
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
  closeHistoryPicker();
  resetHistoryNav();
  // A switch between buffers swaps the draft text via the `text` computed,
  // but any unused split-confirm token doesn't transfer — a fresh buffer is
  // a fresh consent decision.
  pendingSplitConfirm = false;
  // A composition can't meaningfully survive the draft swap — release the
  // store's write-guard for the buffer we're leaving so its remote updates
  // aren't suppressed by a stale composing mark.
  drafts.endComposition();
  // Drain any pending debounced flush for the buffer we're leaving so the
  // server's row reflects the latest body before the next tab sees us
  // switching away. flushBuffer is a no-op if nothing is pending.
  if (oldActive) drafts.flushBuffer(oldActive.networkId, oldActive.target);
  if (
    oldActive &&
    (!newActive ||
      oldActive.target !== newActive.target ||
      oldActive.networkId !== newActive.networkId)
  ) {
    endTypingTo(oldActive);
  }
  // Re-evaluate the outgoing-split estimate for the new buffer's draft. The
  // setter-driven onInput path handles this for keystrokes, but a bare
  // switch doesn't run the setter, so StatusBar's SPLIT/FLOOD indicator
  // would otherwise carry over stale state from the previous buffer.
  if (newActive) {
    publishComposing(text.value);
  } else {
    setComposingState({ chunks: 0, isAction: false });
  }
});

function onPagehide() {
  // Tab close / navigate-away — the WS may already be tearing down, so ship
  // any un-flushed drafts through sendBeacon instead. Idempotent on the
  // server, so a stray pagehide that doesn't actually unload is harmless.
  drafts.flushAllForBeacon();
}

onBeforeUnmount(() => {
  if (active.value) endTypingTo(active.value);
  if (unsubInsert) {
    unsubInsert();
    unsubInsert = null;
  }
  if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPagehide);
  // Overlay state lives in a module-level singleton, so an unmounted
  // MessageInput would otherwise leak its last open strip/picker into the
  // next instance (e.g. switching to system console and back).
  closeStrip();
  closeEmojiStrip();
  closeEmojiPicker();
  closeColorPicker();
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
  // Route picks from StatusBar's overlay-rendered popovers back to the
  // textarea-mutation logic that owns the draft. Re-registered on every
  // mount so closures bind to the live `text`/`inputEl`.
  setComposerOverlayHandlers({
    onNickSelect: onStripSelect,
    onEmojiSelect,
    onColorApply: onApplyColor,
    onStyleApply: onApplyStyle,
    onColorReset: onPickReset,
    onColorClose: closeColorPicker,
    onPickFile,
    onPickCamera,
    onAddress: addressInComposer,
    onFocus: focusInComposer,
    onCancelReply: cancelReply,
    onQuote: quoteIntoDraft,
  });
});

// Paste, file-pick and drop are the composer's own ways into an upload. Held
// from uploading, each answers with the limits modal (useAccountLimits.ts)
// rather than swallowing the file, so the account reads why.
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

// Serves both inputs — a captured photo arrives as a plain File, so the picked
// and the shot path are the same from here on. `e.target` is whichever input
// fired, which is also what gets cleared.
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
 * Put a failed send's text back where the user can act on it.
 *
 * ⚠⚠ The clear is OPTIMISTIC — commitInput runs before the ACK resolves, so by the time a send
 * comes back `not-connected` the composer and the synced draft have already been emptied. That
 * was survivable while a failed send was a rarity; the writable-connection gate (#809) makes it
 * the ordinary outcome of any outage, and "your message vanished, there's a toast, press up-arrow"
 * is not a thing a chat client should ask of you.
 *
 * Restoring the DRAFT is what does the work: the composer's `text` is a computed over the draft
 * for the active buffer, so this refills the input if you're still looking at that buffer, and
 * leaves it waiting for you (on every device) if you're not.
 *
 * ⚠⚠ Addressed to the buffer the send came FROM, never through `text.value` — whose setter
 * targets whatever buffer is active NOW. `/msg nick text` activates the DM before we get here, so
 * writing through the setter would strand the text in the wrong composer. Same trap commitInput
 * documents (#4).
 *
 * ⚠ Never clobbers. The user may have started typing something else in the gap; theirs wins, and
 * the toast (which carries the body) plus up-arrow are the fallback.
 */
function restoreFailedSend(networkId: number, target: string, raw: string): void {
  if (drafts.forBuffer(networkId, target).trim() !== '') return;
  drafts.setLocal(networkId, target, raw);
  // Straight to the server rather than on the debounce, so closing the tab or
  // switching buffers can't lose what we just recovered.
  drafts.flushBuffer(networkId, target);
}

function toastSendFailure(error: string, body: string): void {
  // Translate the small set of ack/error strings into something a person can
  // act on. We keep the failed text in the toast body so the user can copy
  // it; up-arrow also recalls it from local input history.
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

// What input history keeps in place of the line just run, when the line held
// something that must not be stored (a FiSH key). Set by the command, taken by
// commitInput.
let historyKeeps: string | null = null;

// Optimistically clear, but only AFTER we've confirmed the send actually
// hit the wire. Anything we'd otherwise have lost (the typed text, the
// history slot) is still recoverable via up-arrow if delivery later fails.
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
  inputHistory.add(networkId, target, raw, reply);
  socketSend({
    type: 'input-history-add',
    networkId,
    target,
    text: raw,
    ...(reply ? { reply: { messageId: reply.messageId, addressed: !!reply.addressed } } : {}),
  });
  // Clear the draft for the buffer the send came FROM, addressed explicitly
  // rather than through `text.value` (whose setter targets whatever buffer is
  // active *now*). A command like `/msg nick text` calls buffers.activate()
  // before we reach here, so writing through `text.value` would clear the new
  // DM's draft and strand the command in the channel's input. See issue #4.
  drafts.setLocal(networkId, target, '');
  // Empty the draft on the server immediately rather than waiting on the
  // debounce — otherwise a quick send + buffer-close race could leave the
  // row with the old body. flushBuffer drains the pending timer.
  drafts.flushBuffer(networkId, target);
  pendingSplitConfirm = false;
  setComposingState({ chunks: 0, isAction: false });
  resetHistoryNav();
  // A command always re-pins, whatever the setting says, and never reattaches.
  // Its output lands in this buffer through localInfo — /commands, /ignore
  // list, every usage and error line — and those rows are deliberately id-less,
  // which is precisely what maybeBumpNewBelow skips. So keeping your place
  // would drop the answer below the fold with no "Return (N new) ↓" to say it
  // exists, and the command would look like it did nothing. That's the same
  // reasoning the system buffer applies to everything it prints. Sends wearing
  // a command's clothes (/me, /slap, /shrug, /jitsi, …) are messages, not
  // commands; the caller tells them apart by whether the command actually put
  // something on the wire, not by the verb.
  //
  // A buffer scrolled back past the ring (#1711) is still the live view to
  // whoever is in it, not a jump. So a command does return from there, its
  // output waits at the present (heldLocal), and a send follows the setting.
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

  // Re-pin to the bottom so a user who was scrolled up reading history sees
  // their own send land — and the live-append watcher in MessageList keeps
  // following once stickToBottom flips back on. chat.keep_position_on_send
  // opts out of the yank (#628); see shouldRepinOnSend for why a detached
  // buffer overrides it.
  //
  // The buffer tested is the ACTIVE one, not the one the send was addressed to:
  // this decides what happens to the list on screen, and a `/msg nick text` has
  // already activated the DM by the time we get here. That new buffer is never
  // detached, so switching to it still lands at the bottom.
  const detached = !!onScreen?.detached;
  if (detached) {
    // Sending from a detached slice returns to live, the same way the status
    // bar's "Return ↓" does. The message went to the live tail, and a detached
    // buffer holds that tail out of the log — so a plain scroll would land at
    // the end of a stretch of history the message can never appear in, which
    // reads as a failed send. Fetching the tail is the only way to show it.
    const rejoined =
      onScreen?.networkId != null && buffers.reattachToLive(onScreen.networkId, onScreen.target);
    // The request doesn't go out while another history page is already in
    // flight (the downward pager, mid-slice). The buffer is then still
    // detached and the message still isn't loaded, so scrolling would claim an
    // arrival that hasn't happened. Leaving the reader where they are keeps
    // "Return ↓" and its count in front of them — one tap fetches the tail,
    // this message included.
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
  closeHistoryPicker();
  const raw = text.value;
  if (!raw.trim()) return;

  // System buffer (issue #355): app-scoped, no network. It's a command surface,
  // not a chat target — slash commands run through the same dispatcher with a
  // null network, plain text has nowhere to send. Handled before the
  // network-bound path below (which needs active.value).
  if (isSystemBuffer.value && !active.value) {
    if (isPaused.value) return;
    const escaped = raw.startsWith('//');
    if (raw.startsWith('/') && !escaped) {
      // See the same wait on the network path below.
      if (!aliases.loaded && aliases.loading) await aliases.settled();
      handleCommand(raw, null, SYSTEM_KEY);
    } else {
      localInfo(null, SYSTEM_KEY, 'Not a command — type /commands to see what you can run here.');
    }
    systemText.value = '';
    resetHistoryNav();
    // Unconditional, unlike the chat path above: chat.keep_position_on_send is
    // for reading a conversation while replying to it, and this buffer isn't a
    // conversation — you type a command to read what it prints back, so keeping
    // your place would hide the only thing the send produced.
    requestScrollToBottom();
    return;
  }

  if (!active.value) return;
  const { networkId, target } = active.value;

  // Outgoing-flood gate, measured in messages-the-channel-sees: on a multiline
  // network that's the draft/multiline batch count (a big paste is N logical
  // messages, not N raw lines); elsewhere it's the wire-PRIVMSG split estimate.
  // Three tiers:
  //   - /me over one line: hard block (CTCP ACTION can't reasonably split)
  //   - 3+ messages: offer the upload-as-.txt modal (flood)
  //   - 2 messages: gated by chat.allow_split_messages (off → require a second
  //     Send press; on → send silently) — unless both are lines the user typed
  //     (a Quote above a reply, #1119), which go out as they are
  // computeChunks()/multilineCountFor() return 0 for slash commands we don't
  // route through PRIVMSG, so /join, /raw, etc. fall right through. A draft that
  // fits one multiline batch is exactly one message and skips the gate. (#381)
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
        // 3+ messages: offer the upload-as-.txt modal. If they cancel, the
        // already-set pendingSplitConfirm makes the next Send press the
        // override (matching the prior send-again-to-confirm behavior).
        longMessageContent.value = raw;
        longMessageChunks.value = count;
        longMessageMultiline.value = multiline;
        longMessageModalOpen.value = true;
      } else {
        // 2 messages: the cheap toast confirmation — uploading would be
        // overkill for a two-message send.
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

  // A /command under a quote (#1119) is neither: the draft doesn't start with
  // it, so it would go out as channel text — `/msg bob …` included. Say so.
  // `//` there is the same escape as at the top: one slash goes out.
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

  // `//foo` escapes the slash and sends literal `/foo` as a normal message.
  // History keeps the typed `//foo` form so up-arrow round-trips identically.
  const escapedSlash = raw.startsWith('//');
  if (raw.startsWith('/') && !escapedSlash) {
    // Slash commands cover a lot of ground (joins, raws, /me, etc.). Treat
    // /me with the same ACK path as a normal send since it visibly fans out
    // as a chat message; the rest stay best-effort but at least bail out
    // synchronously if the socket is closed so we don't silently swallow
    // them either.
    const said = commands.chatMessagesSent();
    // Cleared first so a stale ack from an earlier command can't be mistaken for
    // this one's.
    commands.clearCommandAcks();
    // A command typed before the alias list has arrived waits for it. Run
    // against an empty list, `/quit` would be the built-in for someone whose
    // `/quit` is an alias, and their own commands would go to the server raw.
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
      if (whole && results.every((result) => !result.ok)) {
        const { origin } = acks[0];
        restoreFailedSend(origin.networkId, origin.target, origin.line);
      }
      // A reply goes back with the send that carried it.
      acks.forEach((ack, i) => {
        if (!results[i].ok) giveBackReply(ack.origin.reply ?? null);
      });
    }
    return;
  }

  if (!sendable.value) return;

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
    // Socket isn't open — don't clear the input, don't pollute history. The
    // user can edit and retry, or wait for the auto-reconnect.
    giveBackReply(taken);
    toastSendFailure('disconnected', raw);
    return;
  }
  typingState = null;
  typingTarget = null;
  clearInactivityTimer();
  commitInput(raw, networkId, target, { isChatMessage: true, reply: taken?.reply ?? null });
  const result = await pending;
  if (!result.ok) {
    toastSendFailure(result.error ?? 'unknown', raw);
    restoreFailedSend(networkId, target, raw);
    giveBackReply(taken);
  }
}

async function onLongMessageConfirm() {
  if (longMessageUploading.value) return;
  const snapshot = longMessageContent.value;
  longMessageUploading.value = true;
  // Clear input first so the URL emitted by the upload pipeline lands in an
  // empty field — replacing the typed message rather than appending after
  // it. emitInsert → insertUrlAtCaret writes into whatever's currently
  // there, so the clear has to happen before the upload completes.
  text.value = '';
  try {
    await uploads.uploadText(snapshot);
    longMessageModalOpen.value = false;
    // The input is short again (just the URL), so the gate is no longer
    // tripped — clear the override flag so the user's next Send goes
    // through normally.
    pendingSplitConfirm = false;
  } catch (_err) {
    // Restore so the user doesn't lose their typed message. Failure detail
    // is already surfaced via the status bar's upload-failed segment.
    text.value = snapshot;
  } finally {
    longMessageUploading.value = false;
  }
}

function onLongMessageCancel() {
  longMessageModalOpen.value = false;
  // pendingSplitConfirm was set when the modal opened, so a subsequent
  // Send press goes through via the existing send-again override path.
}
</script>

<style scoped>
.input {
  background: var(--composer-bg);
  display: flex;
  /* flex-start so the prompt label stays pinned to the first line as the
     textarea grows downward across multiple lines. The send button overrides
     this (align-self: flex-end) to track the bottom of the input area. */
  align-items: flex-start;
  gap: 1ch;
  padding: var(--space-4) var(--space-6);
  /* Containing block for the desktop NickPicker's anchor logic — the
     position:fixed picker still reads coordinates off the form. */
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
  /* Matches the textarea's intrinsic single-row height so the prompt and
     the first text line baseline-align before any growth. */
  line-height: 1.4;
}
/* User modes ride the accent-coloured nick but stay muted, matching the status
   bar's channel name (accent) vs mode suffix (muted) treatment (issue #415). */
.prompt .modes {
  color: var(--fg-muted);
}
.prompt .away {
  color: var(--warn);
}
/* The `>` glyph doubles as the recall-menu toggle (issue #204). It stays a
   bare glyph visually; the tap target is enlarged by a pseudo-element so the
   hit box grows without any negative-margin reflow that could nudge the input
   row height or the first-line baseline. */
.prompt-recall {
  position: relative;
  cursor: pointer;
  /* Disables the iOS double-tap-zoom heuristic and its ~300ms click delay. */
  touch-action: manipulation;
}
.prompt-recall::before {
  content: '';
  position: absolute;
  /* Expand the hittable area on all sides. The rightward bleed lands under the
     textarea (a later sibling that paints on top), so it never steals caret
     taps; the upward bleed sits below the StatusBar's suggestion strip, which
     is z-raised and wins any overlap. */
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
  /* Stick to the bottom of the input area as the textarea grows multi-line,
     instead of riding the first line with the prompt (issue #295). */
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
  /* Native content-driven sizing: the browser grows/shrinks the textarea
     in a single layout pass with content height baked in, so siblings
     (the message-list) never see a transient 'auto' state. max-height
     caps growth at 16 rows; beyond that it scrolls internally. min-height
     locks the empty/initial size to exactly one rendered line at this
     line-height so the row doesn't shift the moment a first character
     lands — `field-sizing: content` otherwise switches from the browser's
     intrinsic `rows="1"` height to the content-derived height on first
     keystroke, and the two can disagree by ~1px. */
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
