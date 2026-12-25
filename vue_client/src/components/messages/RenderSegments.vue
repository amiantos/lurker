<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <!-- Block quotes (#1119): each block's segments recurse into this component. -->
  <template v-if="blocks">
    <template v-for="(block, bi) in blocks" :key="bi"
      ><span v-if="block.quote" class="msg-quote"
        ><RenderSegments
          :segments="block.segments"
          :self-color="selfColor"
          :network-id="networkId"
          :interactive-nicks="interactiveNicks"
          @nick-click="(nick: string, ev: MouseEvent) => $emit('nickClick', nick, ev)"
      /></span>
      <RenderSegments
        v-else
        :segments="block.segments"
        :self-color="selfColor"
        :network-id="networkId"
        :interactive-nicks="interactiveNicks"
        @nick-click="(nick: string, ev: MouseEvent) => $emit('nickClick', nick, ev)"
    /></template>
  </template>
  <template v-for="(seg, i) in segments" v-else :key="i">
    <SpoilerText v-if="seg.spoiler" :seg="seg" />
    <!-- onLinkClick stops propagation: a link click must not fire an enclosing row's handler. -->
    <a
      v-else-if="seg.url"
      class="msg-link"
      :href="seg.url"
      target="_blank"
      rel="noreferrer noopener"
      :style="styleFor(seg)"
      @click="onLinkClick($event, seg.url!)"
      >{{ seg.text }}</a
    >
    <span
      v-else-if="seg.channel && networkId != null"
      class="msg-channel"
      role="button"
      tabindex="0"
      :style="styleFor(seg)"
      @click.stop="openChannel(seg.channel)"
      @keydown.enter.prevent="openChannel(seg.channel)"
      @keydown.space.prevent="openChannel(seg.channel)"
      >{{ seg.text }}</span
    >
    <!-- seg.color / seg.self are set only by the nick pass. -->
    <span
      v-else-if="interactiveNicks && (seg.color != null || seg.self)"
      class="msg-nick"
      :style="styleFor(seg)"
      @click.stop="$emit('nickClick', seg.text, $event)"
      >{{ seg.text }}</span
    >
    <span v-else-if="hasStyle(seg)" :style="styleFor(seg)">{{ seg.text }}</span>
    <template v-else>{{ seg.text }}</template>
  </template>
</template>

<script setup lang="ts">
import { computed, type CSSProperties } from 'vue';
import type { RenderSegment } from '../../utils/nickColor.js';
import { segmentInlineStyle, segmentHasStyle } from '../../utils/nickColor.js';
import { quoteBlocks } from '../../utils/replyText.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { sameNameLoose } from '../../utils/foldName.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useMircPalette } from '../../composables/useNickColors.js';
import { useMediaViewer } from '../../composables/useMediaViewer.js';
import { mediaKindForUrl } from '../../utils/uploadHostMatch.js';
import SpoilerText from './SpoilerText.vue';

// The single renderer for RenderSegments (the output of splitTextByTokens).
// The spoiler branch comes first: a spoiler segment falling through to a plain
// branch would reveal its content. A null `networkId` renders channels as plain text.
const props = withDefaults(
  defineProps<{
    segments: RenderSegment[];
    selfColor?: string | null;
    networkId?: number | null;
    interactiveNicks?: boolean;
    // Draws lines opening with `> ` as block quotes (#1119). For messages only:
    // a notice's `> help` is a service's text, not a quote.
    blockquotes?: boolean;
  }>(),
  { selfColor: null, networkId: null, interactiveNicks: false, blockquotes: false },
);

defineEmits<{
  nickClick: [nick: string, ev: MouseEvent];
}>();

const buffers = useBuffersStore();
const settings = useSettingsStore();
const viewer = useMediaViewer();
const mircPalette = useMircPalette();

// Null renders the plain segment list. Nested renderers are not passed
// `blockquotes`, so the recursion is one level deep.
const blocks = computed(() => (props.blockquotes ? quoteBlocks(props.segments) : null));

function styleFor(seg: RenderSegment): CSSProperties {
  return segmentInlineStyle(seg, props.selfColor ?? null, mircPalette.value) as CSSProperties;
}
function hasStyle(seg: RenderSegment): boolean {
  return segmentHasStyle(seg);
}

// The `image_modal` key gates every viewable kind (#563). Renaming it would
// orphan the stored row of users who turned the viewer off, switching it back on.
function isViewableUrl(url: string): boolean {
  if (settings.effective('chat.image_modal.enabled') !== true) return false;

  return mediaKindForUrl(url) !== null;
}

function onLinkClick(event: MouseEvent, url: string): void {
  event.stopPropagation();

  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  if (!isViewableUrl(url)) return;

  event.preventDefault();
  viewer.open(url);
}

// A buffer is keyed by one canonical casing, so open buffers are matched
// case-insensitively. No optimistic activate otherwise: a mis-cased target would
// leave a stray empty buffer; the server replies with the canonical one.
function openChannel(channel: string): void {
  const nid = props.networkId;
  if (nid == null) return;
  const existing =
    buffers.findByTarget(nid, channel) ??
    buffers.forNetwork(nid).find((b) => sameNameLoose(nid, b.target, channel));
  if (existing) {
    buffers.activate(nid, existing.target);
    return;
  }
  buffers.openBuffer(nid, channel);
}
</script>
