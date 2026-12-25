<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="attachments">
    <!-- Two or more images form a mosaic of cropped cells; the same shape rule as lurker-ios. -->
    <div v-if="mosaic.length" class="mosaic" :class="{ odd: mosaic.length % 2 === 1 }">
      <div v-for="item in mosaic" :key="item.url" class="tile">
        <MessageAttachment
          :preview="item"
          tiled
          @measured="$emit('measured')"
          @activate="openAt(item)"
        />
      </div>
    </div>
    <MessageAttachment
      v-for="item in stacked"
      :key="item.url"
      :preview="item"
      @measured="$emit('measured')"
      @activate="openAt(item)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { ownDecodeUrl, useMediaViewer } from '../../composables/useMediaViewer.js';
import type { LinkPreview } from '../../composables/useLinkPreview.js';
import MessageAttachment from './MessageAttachment.vue';

/** Presentational: receives the list MessageBody has resolved, latched and permitted. */
const props = defineProps<{ previews: LinkPreview[] }>();

defineEmits<{ measured: [] }>();

const viewer = useMediaViewer();

/** Images only: video and audio are never mosaic tiles. */
const images = computed(() => props.previews.filter((p) => p.kind === 'image'));

/**
 * A lone image is not a one-cell mosaic; it renders at its own size through `stacked`.
 * Uncapped: MAX_MEDIA_PER_MESSAGE bounds the count upstream (#773).
 */
const mosaic = computed(() => (images.value.length > 1 ? images.value : []));

/** Everything the mosaic did not take: cards, video, audio, and a lone image. */
const stacked = computed(() => {
  const inMosaic = new Set<LinkPreview>(mosaic.value);
  return props.previews.filter((p) => !inMosaic.has(p));
});

/**
 * Opens the viewer over every image in the message, at the clicked one. The viewer gets the
 * proxy `src` when there is one, not the origin URL (privacy, mixed content); `shareUrl`
 * carries the origin for "copy link". `ownDecodeUrl`: Safari 27 hands a second `<img>` on the
 * same URL the small inline decode's size (#1163).
 */
function openAt(item: LinkPreview): void {
  // Video and audio open on the origin URL: playback is a deliberate click and is not relayed.
  if (item.kind === 'video' || item.kind === 'audio') {
    // Pass the server's kind; the viewer would otherwise guess it from the URL extension.
    viewer.open(item.url, item.kind);
    return;
  }
  const gallery = images.value;
  const at = gallery.indexOf(item);
  if (at === -1) return;
  viewer.openGallery(
    gallery.map((p) => ({ url: p.src != null ? ownDecodeUrl(p.src) : p.url, shareUrl: p.url })),
    at,
  );
}
</script>

<style scoped>
.attachments {
  display: flex;
  flex-direction: column;
  /* The default `stretch` forces an inline image to full width while `max-height` caps its
     height, squashing it. */
  align-items: flex-start;
  gap: var(--space-2);
  margin-top: var(--space-2);
  margin-bottom: var(--space-4);
  max-width: 100%;
  min-width: 0;
}
/* A body with no text: an even inset top and bottom replaces the separation margin (#773).
   Set here because MessageBody is a multi-root fragment, so MessageList's scoped rules never
   reach `.attachments`. */
.attachments.body-only {
  margin-top: var(--space-4);
}
/* Narrowing the card, not the hero inside it, keeps the picture flush to both edges. */
.attachments > :deep(.card) {
  align-self: stretch;
  max-width: 400px;
}

/* One fixed row height: the grid is ceil(n / 2) rows tall, so it is laid out before any image
   loads. */
.mosaic {
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-auto-rows: 160px;
  gap: var(--space-2);
  width: 100%;
  /* Independent of the card's 400px cap. */
  max-width: 480px;
}
/* An odd count leads with a three-up block: the first tile spans two rows and auto-placement
   pairs the rest, so no count leaves a hole. */
.mosaic.odd > .tile:first-child {
  grid-row: span 2;
}

/* The image's wrapper in MessageAttachment is `display: contents`, so clipping and rounding
   live here. */
.tile {
  overflow: hidden;
  border-radius: var(--radius-md);
  /* A grid item's automatic minimum is its content, so a wide image would otherwise refuse to
     shrink and push the second column off the row. */
  min-width: 0;
}
</style>
