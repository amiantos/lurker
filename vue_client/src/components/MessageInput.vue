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
    <div class="field">
      <!-- `+draft/mentions` (lib/composerMentions.ts): the draft again, behind
           the textarea, with only the names it pings marked. The textarea's
           own text sits on top, so the mark reads as a tint under the word. -->
      <div v-if="mentionRunList.length" ref="mirrorEl" class="mirror" aria-hidden="true">
        <span v-for="(run, i) in mentionRunList" :key="i" :class="{ mention: run.on }">{{
          run.text
        }}</span
        >&#8203;
      </div>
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
        @scroll="syncMirrorScroll"
      ></textarea>
    </div>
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
      :groups="mentionGroups"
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
import {
  ref,
  shallowRef,
  computed,
  reactive,
  watch,
  onBeforeUnmount,
  onMounted,
  nextTick,
} from 'vue';
import {
  armMention,
  emptyMentionState,
  mentionPills,
  mentionRuns,
  mentionWords,
  mentionsToSend,
  pruneMentions,
  toggleMention,
  type MentionState,
} from '../lib/composerMentions.js';
import { GROUP_MENTIONS, type GroupMention } from '../../../shared/mentions.js';
import {
  tagSupport,
  useNetworksStore,
  type ClientCertDigest,
  type ClientCertInfo,
  type Network,
} from '../stores/networks.js';
import { SYSTEM_KEY } from '../lib/virtualBuffers.js';
import { helpLines, resolveVerb } from '../lib/commands/registry.js';
import {
  completionContext,
  candidatesFor,
  usageHint,
  isComplete,
  type Candidate,
  type CompletionContext,
  type LiveKind,
  type UsageHint,
} from '../lib/commands/completion.js';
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
import { foldThemeName, themeNameError } from '../../../shared/themePresets.js';
import type { ThemePreset } from '../../../shared/themePresets.js';
import {
  THEME_FILE_MAX_BYTES,
  droppedSettingsNote,
  themeNameFromFileName,
} from '../../../shared/themeFile.js';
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
import { useRepliesStore } from '../stores/replies.js';
import type { PendingReply } from '../stores/replies.js';
import {
  NOT_NICK_CHAR,
  quoteLineFor,
  splitQuoteBlock,
  type QuoteSource,
} from '../utils/replyText.js';
import { formatBytes } from '../utils/formatBytes.js';
import { MAX_REACTION_GRAPHEMES, isValidReactionValue } from '../../../shared/reactions.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useAuthStore } from '../stores/auth.js';
import { useInputHistoryStore } from '../stores/inputHistory.js';
import { useDraftStore } from '../stores/drafts.js';
import { useSettingsStore } from '../stores/settings.js';
import { useUploadsStore, onInsertUrl } from '../stores/uploads.js';
import { useAccountLimits } from '../composables/useAccountLimits.js';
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
import { useToastsStore } from '../stores/toasts.js';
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
import { escapeRegex } from '../../../shared/textMatch.js';
import { parseIgnoreArgs } from '../../../shared/parseIgnore.js';
import { parseHighlightArgs } from '../../../shared/parseHighlight.js';
import { highlightRuleDetailParts } from '../utils/highlightFormat.js';
import { joinMeta } from '../utils/metaLine.js';
import { userDate, userDateTime } from '../utils/userClock.js';
import {
  ACCEPTED_FILE_TYPES,
  CAMERA_CAPTURE_TYPES,
  isUploadableType,
  pastedUploadFile,
} from '../utils/uploaders.js';
import { insertWithPadding } from '../utils/insertAtCaret.js';
import { useWhoisStore } from '../stores/whois.js';
import { useChanlistStore } from '../stores/chanlist.js';
import { useChannelListModal } from '../composables/useChannelListModal.js';
import { useChannelModal } from '../composables/useChannelModal.js';
import { socketSend, socketSendWithAck, type AckResult } from '../composables/useSocket.js';
import { requestScrollToBottom } from '../composables/useScrollState.js';
import { setComposingState } from '../composables/useComposing.js';
import {
  chunkCountForSay,
  chunkCountForAction,
  byteLen,
  lineCountForSay,
  multilineMessageCount,
  splitGateFor,
  textBudgetFor,
  type MultilineLimits,
} from '../utils/messageSplit.js';
import { shouldRepinOnSend } from '../utils/sendScroll.js';
import {
  autoMarkupLevel,
  markupLiterals,
  outgoingMarkup,
  type MarkupLevel,
} from '../../../shared/formatMarkup.js';
import { buildNickCandidates } from '../utils/nickCompletion.js';
import { folderFor } from '../utils/foldName.js';
import { formatShortcut } from '../utils/formatShortcut.js';
import { useDisplayNames } from '../composables/useDisplayNames.js';
import { buildChannelCandidates } from '../utils/channelCompletion.js';
import { parseAwayFlag } from '../utils/awayFlag.js';
import {
  findActiveShortcode,
  findCompletedShortcode,
  loadEmoji,
  reactionFromInput,
} from '../utils/emojiShortcodes.js';
import type { EmojiMatch } from '../utils/emojiData.js';
import NickPicker from './NickPicker.vue';
import ChannelPicker from './ChannelPicker.vue';
import CommandPicker from './CommandPicker.vue';
import HistoryPicker from './HistoryPicker.vue';
import EmojiPicker from './EmojiPicker.vue';
import LongMessageUploadModal from './LongMessageUploadModal.vue';
import { useSelfLabel } from '../composables/useSelfLabel.js';
import { useViewport } from '../composables/useViewport.js';
import {
  useComposerOverlay,
  setComposerOverlayHandlers,
  setNickStrip,
  setComposerMentions,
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
} from '../composables/useComposerOverlay.js';
import { useNickColors } from '../composables/useNickColors.js';
import type { Buffer } from '../stores/buffers.js';
import { isImeKey } from '../composables/useImeSafeInput.js';
import { CircleArrowUpIcon } from '@lucide/vue';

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
const channelListModal = useChannelListModal();
const channelModal = useChannelModal();
const nickColors = useNickColors();
const nickMetadata = useNickMetadataStore();
const displayNames = useDisplayNames();

// The ignore rules visible from this network, in /ignore-listing order: globals
// first (scope null), then this network's own (scope = networkId). The index a
// user sees in /ignore maps 1:1 to this array, so /unignore <n> resolves the
// right rule and its scope.
function combinedIgnores(networkId: number | null): { entry: IgnoreEntry; scope: number | null }[] {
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

// ─── Mentions (`+draft/mentions`, a prototype) ──────────────────────────────
// Who each buffer's draft pings; see lib/composerMentions.ts for the model.
// Kept here and not with the synced draft: it does not cross devices or
// survive a reload yet.
const mentionStates = reactive(new Map<string, MentionState>());
const NO_MENTIONS = emptyMentionState();
const mirrorEl = ref<HTMLElement | null>(null);
// The network can carry the tag at all: then every line says who it is for,
// if only "nobody".
const mentionsCarried = computed(() => {
  const a = active.value;
  return !!a && tagSupport(networks.states[a.networkId]).mention;
});
// And there is someone to name: a channel.
const mentionsOffered = computed(
  () => mentionsCarried.value && !!active.value && isChannelTarget(active.value.target),
);
// A command's arguments are not something said — except /me's.
const commandLine = computed(() => /^\/(?!\/|me\s)/i.test(text.value));
const mentionState = computed(() => mentionStates.get(networks.activeKey ?? '') ?? NO_MENTIONS);
const mentionFold = computed(() => folderFor(active.value?.networkId));
// Folded nick → the nick as the channel spells it, ourselves left out.
const mentionMembers = computed(() => {
  const map = new Map<string, string>();
  if (!mentionsOffered.value) return map;
  const fold = mentionFold.value;
  const own = fold(ownNick.value || '');
  for (const m of buffer.value?.members ?? []) {
    const nick = typeof m === 'string' ? m : m?.nick;
    if (nick && fold(nick) !== own) map.set(fold(nick), nick);
  }
  return map;
});
const mentionWordList = computed(() => {
  if (!mentionsOffered.value) return [];
  const value = text.value;
  if (commandLine.value) return [];
  const fold = mentionFold.value;
  const members = mentionMembers.value;
  return mentionWords(value, (word) => members.get(fold(word)) ?? null, fold);
});
const mentionReply = computed(() => {
  if (!mentionsOffered.value) return null;
  const reply = replies.forKey(networks.activeKey);
  if (!reply || reply.self) return null;
  return { nick: reply.nick, key: mentionFold.value(reply.nick) };
});
const mentionPillList = computed(() =>
  mentionPills(mentionWordList.value, mentionState.value, mentionReply.value),
);
const mentionRunList = computed(() =>
  mentionPillList.value.some((p) => p.on)
    ? mentionRuns(text.value, mentionWordList.value, mentionPillList.value)
    : [],
);
// A name that has left the draft is no longer armed.
watch(mentionWordList, (words) => {
  const key = networks.activeKey;
  const state = key ? mentionStates.get(key) : undefined;
  if (!key || !state) return;
  const pruned = pruneMentions(state, words);
  if (pruned !== state) mentionStates.set(key, pruned);
});
// The groups the `@` menu offers: `@ops` to anyone, `@everyone` and `@here` to
// the channel's ops — a reader only counts those from an op, so offering them
// to anyone else would be offering something that does nothing.
const mentionGroups = computed<GroupMention[]>(() => {
  if (!mentionsOffered.value || commandLine.value) return [];
  const fold = mentionFold.value;
  const own = fold(ownNick.value || '');
  const me = (buffer.value?.members ?? []).find(
    (m) => typeof m === 'object' && fold(m.nick || '') === own,
  );
  const op = !!me && typeof me === 'object' && me.modes?.some((m) => 'qaoh'.includes(m));
  return op ? [...GROUP_MENTIONS] : ['ops'];
});
function setMention(name: string, on: boolean): void {
  const key = networks.activeKey;
  if (!key || !mentionsOffered.value) return;
  const mentionKey = name.startsWith('$') ? name : mentionFold.value(name);
  const state = mentionStates.get(key) ?? emptyMentionState();
  mentionStates.set(
    key,
    on ? armMention(state, mentionKey) : toggleMention(state, mentionKey, false),
  );
}
// The status bar's × on a mention: the name is no longer pinged, its word stays.
function removeMention(mentionKey: string): void {
  const key = networks.activeKey;
  if (!key) return;
  const state = mentionStates.get(key) ?? emptyMentionState();
  mentionStates.set(key, toggleMention(state, mentionKey, false));
}
// The status bar shows who the draft pings.
watch(
  mentionPillList,
  (pills) => {
    const networkId = active.value?.networkId;
    setComposerMentions(
      pills
        .filter((p) => p.on)
        .map((p) => ({
          key: p.key,
          label: p.label,
          color: p.group || networkId == null ? null : nickColors.color(p.name, networkId),
        })),
    );
  },
  { immediate: true },
);
// What a send says about mentions, and the draft's state let go with it. Read
// BEFORE the reply is taken and the input cleared: both feed it.
function takeMentions(): { mentions?: string[] } {
  if (!mentionsCarried.value) return {};
  const mentions = mentionsOffered.value ? mentionsToSend(mentionPillList.value) : [];
  const key = networks.activeKey;
  if (key) mentionStates.delete(key);
  return { mentions };
}
// A completed nick is a mention; a pick the cycle has moved past is not.
function armCompleted(pick: string): void {
  if (!completion?.nicks) return;
  if (completion.armed) setMentionArmedByCycle(completion.armed, false);
  const group = pick.startsWith('@') ? pick.slice(1).toLowerCase() : '';
  const name = (GROUP_MENTIONS as readonly string[]).includes(group) ? `$${group}` : pick;
  const mentionKey = name.startsWith('$') ? name : mentionFold.value(name);
  const already = mentionState.value.armed.includes(mentionKey);
  completion.armed = already ? undefined : name;
  if (!already) setMention(name, true);
}
function setMentionArmedByCycle(name: string, on: boolean): void {
  const key = networks.activeKey;
  const state = key ? mentionStates.get(key) : undefined;
  if (!key || !state) return;
  const mentionKey = name.startsWith('$') ? name : mentionFold.value(name);
  if (!on) mentionStates.set(key, { ...state, armed: state.armed.filter((k) => k !== mentionKey) });
}
function syncMirrorScroll(): void {
  if (mirrorEl.value && inputEl.value) mirrorEl.value.scrollTop = inputEl.value.scrollTop;
}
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
const COMMANDS_SEEN_SETTING = 'hints.commands_seen';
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
  // The matches are nicks being said (not a command's argument, not channels):
  // the pick is a mention (`+draft/mentions`). `armed` is the name this session
  // armed, taken back when the cycle moves on.
  nicks?: boolean;
  armed?: string;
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
type TakenReply = { key: string; reply: PendingReply };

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
  armCompleted(pick);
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
  // The pick is a nick being said: a mention.
  nicks?: boolean;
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
    nicks: opts.nicks,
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

  completion = { prefix, tail, suffix, matches, index: 0, caret: 0, nicks: !isChannel };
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
    // Not a command's nick argument (`/msg al`): that names a target.
    nicks: !commandCtx,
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
    nicks: !commandCtx,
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
    onMentionRemove: removeMention,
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
    const said = chatMessagesSent;
    // Cleared first so a stale ack from an earlier command can't be mistaken for
    // this one's.
    pendingCommandAcks = [];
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
      isChatMessage: chatMessagesSent > said,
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
  const mentioned = takeMentions();
  const taken = takeReply();
  const pending = socketSendWithAck({
    type: 'send',
    networkId,
    target,
    ...asked(wireText),
    ...(taken ? { replyTo: taken.reply.messageId } : {}),
    ...mentioned,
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
  if (entry.expiresAt) parts.push(`(expires ${userDateTime(entry.expiresAt) || entry.expiresAt})`);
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
    localInfo(networkId, target, `a reaction can be at most ${MAX_REACTION_GRAPHEMES} characters`);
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
    if (!buf || buf.target.startsWith(':')) return `no open buffer named ${name} on this network.`;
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
    const detail = [cmd.source && `source: ${cmd.source}`, cmd.pattern && `pattern: ${cmd.pattern}`]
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
      localInfo(networkId, target, `/dcc send: pick a file to send to ${cmd.nick}, or upload one`);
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
  return [`#${f.id}`, f.name, formatBytes(f.size), f.peer_nick ? `from ${f.peer_nick}` : f.origin];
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

async function runTheme(argLine: string, networkId: number | null, target: string): Promise<void> {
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
      themeImportReply = reply;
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
  const stored = (net as Record<string, unknown>).client_cert as ClientCertInfo | null | undefined;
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
    const rows = opts.map((o) => [`  ${o.key}`, formatSettingValue(o, settings.effective(o.key))]);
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
      for (const commandLine of helpLines()) localInfo(networkId, target, commandLine);
      // The input bar's "try /commands" has done its job (#1494). Best-effort:
      // a failed write leaves the hint up until the next run. Not held for the
      // settings to load: writing it twice is harmless, missing it is not.
      if (settings.effective(COMMANDS_SEEN_SETTING) !== true) {
        settings.setValue(COMMANDS_SEEN_SETTING, true).catch(() => {});
      }
      return true;
    case 'away':
    case 'back': {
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
    case 'ignore':
      return runIgnore(argLine, networkId, target);
    case 'unignore':
      return runUnignore(argLine, networkId, target);
    case 'alias':
      return runAlias(argLine, networkId, target);
    case 'unalias':
      return runAlias(argLine ? `-${argLine.replace(/^-/, '')}` : '', networkId, target, 'unalias');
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
    case 'keyx': {
      // FiSH (#1607). The server holds the keys and answers in this buffer.
      const here = networkId ? buffers.byKey(bufferKey(networkId, target)) : null;
      // History keeps the command without its key, whatever was typed to get
      // here (an alias, a key with spaces that is about to be refused).
      if (verb === 'setkey') historyKeeps = withoutFishKey(`/setkey ${argLine}`);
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
    case 'relay':
      // Mark/unmark/list relay bots on this network (#277). Network-scoped: a
      // relay mark is per-(network, nick), so it needs an active network.
      return runRelay(argLine, networkId, target);
    case 'react':
      return runReact(argLine, networkId, target, line);
    case 'delete':
      return runDelete(argLine, networkId, target, line);
    case 'me': {
      // A /me can be the reply (#993) — any other command leaves it pending, and
      // so does an empty /me, which the server refuses without sending anything.
      const mentioned = argLine.trim() ? takeMentions() : {};
      const taken = argLine.trim() ? takeReply() : null;
      const sent = ackedSend(
        {
          type: 'action',
          networkId,
          target,
          ...asked(argLine),
          ...(taken ? { replyTo: taken.reply.messageId } : {}),
          ...mentioned,
        },
        argLine,
        { networkId, target, line, reply: taken },
      );
      if (!sent) giveBackReply(taken);
      return sent;
    }
    case 'ctcp': {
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
    case 'ping': {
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
        { type: 'ctcp', networkId, target: who, issuingTarget: target, ctcpType: 'PING', args: '' },
        line,
      );
    }
    case 'msg':
    case 'query': {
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
    case 'ns':
    case 'cs': {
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
    case 'join':
    case 'j':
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
    case 'part':
    case 'leave':
    case 'p': {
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
    case 'close':
      // Close the current buffer. For channels this also PARTs; for DMs it
      // just hides the buffer. Server pseudo-buffers can't be closed.
      return sendOrToast({ type: 'close-buffer', networkId, target }, line);
    case 'clear': {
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
    case 'merge': {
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
    case 'export': {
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
    case 'retention': {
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
        return sendOrToast(
          { type: 'set-buffer-retention', networkId, target, maxLines: null },
          line,
        );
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
    // Metadata set on somebody else (#1449): kept by Lurker, never sent to the
    // network. The server echoes a save to every session.
    case 'nickmeta': {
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
    case 'metadata':
    case 'avatar':
    case 'color':
    case 'tz':
    case 'displayname': {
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
    case 'save':
      // Keep the password just given to NickServ as the network's login
      // (#1412). The server holds the offer and answers in this buffer.
      return sendOrToast({ type: 'save-login', networkId, issuingTarget: target }, line);
    case 'flushq': {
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
    case 'whois': {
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
    case 'kick': {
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
    case 'rename': {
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
    case 'invite': {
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
    case 'topic': {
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
    case 'channel':
    case 'chan': {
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
    case 'nick': {
      const newNick = rest[0];
      if (!newNick) {
        localInfo(networkId, target, 'usage: /nick <newnick>');
        return true;
      }
      return sendRaw(networkId, target, `NICK ${newNick}`, line);
    }
    case 'mode': {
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
      const looksLikeFlagsOnly =
        /^[+-]/.test(rest[0]) && !isChannelArgAmbiguous(rest[0], networkId);
      if (looksLikeFlagsOnly && isChannelTarget(target)) {
        return sendRaw(networkId, target, `MODE ${target} ${rest.join(' ')}`, line);
      }
      return sendRaw(networkId, target, `MODE ${argLine}`, line);
    }
    // `/disconnect` is the word people reach for when a network is stuck in a
    // reconnect loop, and until #785 it fell through to the raw-line default —
    // so it went out as an unknown IRC command (and during a backoff, nowhere at
    // all). It means the same thing as /quit here: stop this network.
    case 'disconnect':
    case 'quit': {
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
    case 'reconnect':
      // restartNetwork is idempotent: it works whether the network is still
      // connected, mid-reconnect, or fully stopped after /quit.
      networks.reconnect(networkId).catch((err) => {
        localInfo(networkId, target, `/reconnect failed: ${err.message || 'could not reconnect'}`);
      });
      return true;
    case 'list': {
      // Open the channel-list browser (the same surface as the network context
      // menu) rather than piping a raw LIST into the buffer (#335). The modal
      // self-fetches on open; an argument pre-seeds its filter via the chanlist
      // store, which the modal reads as its initial query.
      const q = argLine.trim();
      if (q) chanlist.setQuery(networkId, q);
      channelListModal.open(networkId);
      return true;
    }
    case 'jitsi':
    case 'talk': {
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
    case 'op':
      return modeShortcut(networkId, target, rest, '+', 'o', 'usage: /op [#chan] <nick…>', line);
    case 'deop':
      return modeShortcut(networkId, target, rest, '-', 'o', 'usage: /deop [#chan] <nick…>', line);
    case 'voice':
      return modeShortcut(networkId, target, rest, '+', 'v', 'usage: /voice [#chan] <nick…>', line);
    case 'devoice':
      return modeShortcut(
        networkId,
        target,
        rest,
        '-',
        'v',
        'usage: /devoice [#chan] <nick…>',
        line,
      );
    case 'halfop':
      return modeShortcut(
        networkId,
        target,
        rest,
        '+',
        'h',
        'usage: /halfop [#chan] <nick…>',
        line,
      );
    case 'dehalfop':
      return modeShortcut(
        networkId,
        target,
        rest,
        '-',
        'h',
        'usage: /dehalfop [#chan] <nick…>',
        line,
      );
    case 'ban':
      return modeShortcut(
        networkId,
        target,
        rest,
        '+',
        'b',
        'usage: /ban [#chan] <nick|mask>',
        line,
      );
    case 'unban':
      return modeShortcut(networkId, target, rest, '-', 'b', 'usage: /unban [#chan] <mask>', line);
    case 'quiet':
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
    case 'unquiet':
      if (quietUnavailable(networkId, target)) return true;
      return modeShortcut(
        networkId,
        target,
        rest,
        '-',
        'q',
        'usage: /unquiet [#chan] <mask>',
        line,
      );
    case 'kickban': {
      // Ban first (so they can't instantly rejoin), then kick. A leading #chan
      // is optional; otherwise the current channel is used.
      let channel = isChannelTarget(target) ? target : null;
      let args = rest;
      if (isChannelArg(rest[0])) {
        channel = rest[0];
        args = rest.slice(1);
      }
      if (!channel) {
        localInfo(
          networkId,
          target,
          'usage: /kickban [#chan] <nick> [reason] — no channel context',
        );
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
    case 'cycle':
    case 'hop': {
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
    case 'notice': {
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
    case 'slap': {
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
    case 'say': {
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
    case 'format':
    case 'f':
    case 'plain': {
      // The text, said here, read for typed formatting whatever
      // input.auto_format says (#1610): /format reads markdown and `$` tokens,
      // /plain reads neither. Like a typed line, it can be the reply.
      if (isServer.value) {
        localInfo(networkId, target, `usage: /${verb} <text> — run inside a channel or DM`);
        return true;
      }
      if (!argLine.trim()) return true;
      const mentioned = takeMentions();
      const taken = takeReply();
      const sent = ackedSend(
        {
          type: 'send',
          networkId,
          target,
          ...asked(argLine, verb === 'plain' ? 'spoiler' : 'all'),
          ...(taken ? { replyTo: taken.reply.messageId } : {}),
          ...mentioned,
        },
        argLine,
        { networkId, target, line, reply: taken },
      );
      if (!sent) giveBackReply(taken);
      return sent;
    }
    case 'shrug': {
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
/* The textarea and what rides with it: the mention marks behind it. The prompt and the send button stay beside the
   text alone. */
.field {
  flex: 1;
  min-width: 0;
  position: relative;
  display: flex;
  flex-direction: column;
}
/* The draft laid out exactly as the textarea lays it out, text unseen: only
   the marks show, under the textarea's own words. */
.mirror {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  max-height: calc(1.4em * 16);
  overflow: hidden;
  pointer-events: none;
  color: transparent;
  line-height: 1.4;
  white-space: pre-wrap;
  overflow-wrap: break-word;
}
.mirror .mention {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
  border-radius: var(--radius-sm, 2px);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent);
}
textarea {
  flex: none;
  width: 100%;
  min-width: 0;
  position: relative;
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
