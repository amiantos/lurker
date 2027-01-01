<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <RenderSegments
    v-if="shownSegments.length"
    :segments="shownSegments"
    :self-color="selfColor"
    :network-id="networkId"
    :interactive-nicks="interactiveNicks"
    :blockquotes="blockquotes"
    @nick-click="(nick: string, ev: MouseEvent) => $emit('nickClick', nick, ev)"
  />
  <!-- `body-only`: an attachments-only body has no line box, so the row's
       `align-items: baseline` would align the nick to whatever the attachment exposes. -->
  <MessageAttachments
    v-if="visible.length"
    :class="{ 'body-only': !shownSegments.length }"
    :previews="visible"
    @measured="$emit('measured')"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useSettingsStore } from '../../stores/settings.js';
import { useConfigStore } from '../../stores/config.js';
import {
  previewableUrls,
  hideableUrls,
  segmentsWithoutUrls,
  MAX_CARDS_PER_MESSAGE,
} from '../../utils/previewUrls.js';
import type { RenderSegment } from '../../utils/nickColor.js';
import {
  useLinkPreview,
  usePreviewsSettled,
  type LinkPreview,
} from '../../composables/useLinkPreview.js';
import RenderSegments from './RenderSegments.vue';
import MessageAttachments from './MessageAttachments.vue';

/**
 * A message's text and its attachments in one component, so that hiding a URL from the body
 * and revealing its attachment come from one derivation. Mounted only where usePreviewBody's
 * gate passes. Previews are primed at message ingest; this only reads them.
 */
const props = withDefaults(
  defineProps<{
    /** The raw message text. The URL source, and what edge positions are measured against. */
    text: string | null | undefined;
    /**
     * The body, split by the caller's nick/emoji pass. For an action this is `"<nick> <text>"`
     * while `text` is the text alone: URL position is measured against what the author typed.
     */
    segments: RenderSegment[];
    selfColor?: string | null;
    networkId?: number | null;
    /** With networkId, where the preview settings are read (#1768). */
    bufferId?: number | null;
    interactiveNicks?: boolean;
    /** Passed through to RenderSegments: `> …` lines as block quotes. */
    blockquotes?: boolean;
  }>(),
  { selfColor: null, networkId: null, bufferId: null, interactiveNicks: false, blockquotes: false },
);

defineEmits<{
  nickClick: [nick: string, ev: MouseEvent];
  measured: [];
}>();

const settings = useSettingsStore();
const config = useConfigStore();

// ANDed with the instance feature flag: a stored `true` must not render on an instance where
// the preview routes are not mounted.
const toggles = computed(() => {
  const scope = { networkId: props.networkId, bufferId: props.bufferId };
  return {
    inlineMedia:
      config.linkPreviews && settings.effectiveFor('chat.inline_media.enabled', scope) === true,
    linkPreviews:
      config.linkPreviews && settings.effectiveFor('chat.link_previews.enabled', scope) === true,
    hideInlineUrls: settings.effectiveFor('chat.inline_media.hide_urls', scope) === true,
  };
});

const urls = computed(() => previewableUrls(props.text, toggles.value));

// `useLinkPreview` on a URL nobody primed returns a permanently null ref, which renders nothing.
const entries = computed(() => urls.value.map((url) => useLinkPreview(url)));

// Atomic reveal: no attachment shows until every URL in the message has an answer, so the
// arrangement never depends on when a sibling resolves. The text is gated by the same latch, so
// a URL leaves the body in the frame its image appears; gating the text on `settled` instead
// would un-hide a URL for a tick when a settings flip admits a new one. Not a timeout: the
// server allows 10s of queue wait plus 30s to resolve each URL. Not predicted from the URL list
// either: extensionless hosts (imgur, twimg) are guessed as cards and resolve as media.
const settled = usePreviewsSettled(urls);

/**
 * The URLs this message has committed to showing. A per-URL set that only grows: new URLs stay
 * hidden until the whole set settles, and anything already painted stays painted.
 * Watches `urls` as well as `settled`: admitting an already-resolved URL leaves `settled`
 * true, so a watcher on it alone would not run.
 */
const shown = ref<ReadonlySet<string>>(new Set());
watch(
  [settled, urls],
  ([ok]) => {
    if (!ok) return;
    const next = new Set(shown.value);
    for (const url of urls.value) next.add(url);
    if (next.size !== shown.value.size) shown.value = next;
  },
  { immediate: true },
);

/**
 * Previews that are resolved and allowed by the settings, judged by the server's answer
 * rather than the extension guess that prompted the request: a `.jpg` that redirects to an
 * HTML page would otherwise render a card with link previews off.
 */
const visible = computed<LinkPreview[]>(() => {
  const out: LinkPreview[] = [];
  let cards = 0;
  for (const entry of entries.value) {
    const p = entry.value;
    if (!p || p.status !== 'ok') continue;
    if (!shown.value.has(p.url)) continue;
    if (isMedia(p) ? !toggles.value.inlineMedia : !toggles.value.linkPreviews) continue;
    // The card cap applies to the resolved kind: image-looking URLs that resolve as pages are
    // charged to the media budget by `previewableUrls` and would otherwise escape it.
    if (!rendersInline(p)) {
      if (cards >= MAX_CARDS_PER_MESSAGE) continue;
      cards++;
    }
    out.push(p);
  }
  return out;
});

/** Which setting governs the link, by the server's kind. Video and audio count even when they
 * render as cards, because `previewableUrls` charges them to the inline-media toggle. */
function isMedia(p: LinkPreview): boolean {
  return p.kind === 'image' || p.kind === 'video' || p.kind === 'audio';
}

/** The content itself is on screen, not a card naming it: images, and video/audio with a poster. */
function rendersInline(p: LinkPreview): boolean {
  return p.kind === 'image' || ((p.kind === 'video' || p.kind === 'audio') && !!p.thumb);
}

/**
 * URLs dropped from the body because the thing itself is on screen. A card never takes its
 * link away. Drawn from `visible`, so a URL that failed to resolve, was capped or is switched
 * off keeps its text.
 */
const hiddenUrls = computed(() =>
  hideableUrls(props.text, new Set(visible.value.filter(rendersInline).map((p) => p.url))),
);

const shownSegments = computed(() =>
  toggles.value.hideInlineUrls
    ? segmentsWithoutUrls(props.segments, hiddenUrls.value)
    : props.segments,
);
</script>
