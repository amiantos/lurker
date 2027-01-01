<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <!-- The span reserves the box, not the `<img>`: `.inline-image` sets `width: auto; height: auto`,
       so Blink gives a pending `alt=""` image no box and it would jump 0 -> 240px at decode (#705).
       The wrapper has no handlers, so the letterbox around a small image leaves clicks to the row. -->
  <span
    v-if="preview.kind === 'image' && preview.src"
    :class="tiled ? 'dim-passthrough' : hasDimensions ? 'dim-reserve' : 'dim-reserve dim-fallback'"
    :style="reserveStyle"
  >
    <img
      class="inline-image"
      :class="{ 'tile-item': tiled, 'in-reserve': !tiled }"
      :src="preview.src"
      :width="preview.thumbWidth || undefined"
      :height="preview.thumbHeight || undefined"
      alt=""
      loading="lazy"
      decoding="async"
      :role="viewerEnabled ? 'button' : undefined"
      :tabindex="viewerEnabled ? 0 : undefined"
      :aria-label="viewerEnabled ? imageLabel : undefined"
      @load="$emit('measured')"
      @click="onImageClick"
      @keydown.enter.prevent="activate"
      @keydown.space.prevent="activate"
    />
  </span>
  <!-- The poster is served from this server's own route, so rendering it fetches nothing from the
       origin. With the viewer off it is a link: the body hides the URL text for inline media
       (MessageBody.rendersInline), so this element is the only path to the clip. -->
  <span
    v-else-if="isMediaFile && preview.thumb && !thumbFailed"
    class="media-reserve"
    :class="hasDimensions ? 'dim-reserve' : 'dim-reserve dim-fallback'"
    :style="reserveStyle"
  >
    <img
      v-if="viewerEnabled"
      class="inline-image in-reserve"
      :src="preview.thumb"
      :width="preview.thumbWidth || undefined"
      :height="preview.thumbHeight || undefined"
      alt=""
      loading="lazy"
      decoding="async"
      role="button"
      tabindex="0"
      :aria-label="`Play ${mediaName}`"
      @load="$emit('measured')"
      @error="onThumbError"
      @click="onImageClick"
      @keydown.enter.prevent="activate"
      @keydown.space.prevent="activate"
    />
    <a
      v-else
      class="media-link"
      :href="preview.url"
      target="_blank"
      rel="noreferrer noopener"
      :aria-label="`Open ${mediaName}`"
      @click.stop
    >
      <img
        class="inline-image in-reserve"
        :src="preview.thumb"
        :width="preview.thumbWidth || undefined"
        :height="preview.thumbHeight || undefined"
        alt=""
        loading="lazy"
        decoding="async"
        @load="$emit('measured')"
        @error="onThumbError"
      />
    </a>
    <span class="media-badge" aria-hidden="true">{{ preview.kind === 'video' ? '▶' : '♪' }}</span>
  </span>
  <!-- No `src`: an inline `<video>` fetches before anyone asks (docs/SELF_HOSTING.md).
       Only the title is a link: a full-card anchor would swallow the row click, which on touch is
       the only thing that opens the message-actions sheet.
       No `measured` emit: the height is final at first paint. -->
  <div v-else-if="isMediaFile" class="card card-file">
    <span class="file-badge" aria-hidden="true">{{ preview.kind === 'video' ? '▶' : '♪' }}</span>
    <div class="card-text">
      <!-- A plain click with the viewer on opens the overlay's player; copy, middle-click and
           modifier-clicks keep their browser meanings. -->
      <a
        class="card-title"
        :href="preview.url"
        target="_blank"
        rel="noreferrer noopener"
        @click="onMediaTitleClick"
        >{{ mediaName }}</a
      >
      <div class="card-desc">{{ mediaTypeLabel }}</div>
    </div>
  </div>

  <div
    v-else
    class="card"
    :class="{
      'card-video': hasPlayer,
      'card-column': hasPlayer || cardShape === 'hero',
      'card-text-only': textOnly,
    }"
  >
    <!-- Not gated on `preview.title`, which can be absent; `heading` is never empty. -->
    <div class="card-text">
      <!-- No `:title`: a link takes its name from its content, so the attribute would become the
           accessible description and be announced twice. -->
      <a
        class="card-title"
        :href="preview.url"
        target="_blank"
        rel="noreferrer noopener"
        @click.stop
        >{{ heading }}</a
      >
      <div v-if="preview.description" class="card-desc">{{ preview.description }}</div>
    </div>

    <!-- Not gated on a thumbnail: a video with none keeps the box the play control lives in. -->
    <div v-if="hasPlayer" class="card-media">
      <!-- The iframe does not exist until clicked, so nothing is requested from the video host on
           render. -->
      <!-- `origin`, not `no-referrer`: YouTube validates the embedding page from `Referer` and
           refuses every video without one (Error 153). The provider learns `scheme://host`, never
           the path. -->
      <iframe
        v-if="playing"
        ref="embedEl"
        class="card-embed"
        :src="preview.embedUrl"
        :title="`${heading} — video player`"
        allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
        referrerpolicy="origin"
        allowfullscreen
      ></iframe>
      <!-- Named from `heading`: `preview.title` can be absent or empty. -->
      <button
        v-else
        type="button"
        class="card-play"
        :aria-label="`Play ${heading}`"
        @click.stop="play"
      >
        <img
          v-if="preview.thumb && !thumbFailed"
          class="card-thumb-wide"
          :src="preview.thumb"
          alt=""
          loading="lazy"
          @error="onThumbError"
        />
        <span class="play-badge" aria-hidden="true">▶</span>
      </button>
    </div>
    <!-- A fixed box with the image fitted inside: `og:image:width`/`height` are declared, not
         measured, and layout may not depend on bytes.
         `contain`, not `cover`: a 4:3 or portrait share image cropped to the band loses its subject. -->
    <div v-else-if="cardShape === 'hero'" class="card-hero">
      <img
        class="card-hero-img"
        :src="preview.thumb"
        alt=""
        loading="lazy"
        decoding="async"
        @error="onThumbError"
      />
    </div>
    <img
      v-else-if="cardShape === 'square'"
      class="card-thumb"
      :src="preview.thumb"
      alt=""
      loading="lazy"
      decoding="async"
      @error="onThumbError"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import { previewLayoutChanging, type LinkPreview } from '../../composables/useLinkPreview.js';
import { useSettingsStore } from '../../stores/settings.js';

// Renders one already-resolved, already-permitted preview; MessageAttachments checks settings.
const props = defineProps<{
  preview: LinkPreview;
  /** A mosaic cell: sized by the grid and cropped to fill. */
  tiled?: boolean;
}>();

// `measured` is a safety net: `reserveStyle` should already hold the box, and the list re-pins
// only when the reader is at the tail (#705).
// `activate` goes to the parent, which knows the rest of the set for a gallery.
const emit = defineEmits<{ measured: []; activate: [] }>();

const settings = useSettingsStore();
const playing = ref(false);
const embedEl = useTemplateRef<HTMLIFrameElement>('embedEl');

const isVideo = computed(() => props.preview.kind === 'video-embed' && !!props.preview.embedUrl);

/**
 * `chat.link_previews.text_only` (#1706): title and one line of description, nothing else. A video
 * loses its player with its picture; the title still links to it.
 */
const textOnly = computed(() => settings.effective('chat.link_previews.text_only') === true);
const hasPlayer = computed(() => isVideo.value && !textOnly.value);
// `sync`: the list has to measure its anchor row before any card re-renders at its new height.
watch(
  textOnly,
  () => {
    previewLayoutChanging();
    // The player is gone with the picture. Left set, turning the setting off would rebuild the
    // iframe and start the video with no click.
    playing.value = false;
  },
  { flush: 'sync' },
);

/**
 * Never empty: a card is ok on a title or an image, so the title can be absent.
 * `hostname`, not `host`: the server's own fallback is `url.hostname`, without the port.
 */
const heading = computed(() => {
  const p = props.preview;
  if (p.title) return p.title;
  if (p.siteName) return p.siteName;
  try {
    return new URL(p.url).hostname || p.url;
  } catch {
    return p.url;
  }
});

/**
 * A card picture or poster that failed to load is dropped, and the card renders as if it had
 * none (#1240).
 * `previewLayoutChanging` runs before the row shrinks so the list can hold a scrolled-up
 * reader's place; a video card keeps its box.
 */
const thumbFailed = ref(false);
function onThumbError(): void {
  if (thumbFailed.value) return;
  if (!isVideo.value) previewLayoutChanging();
  thumbFailed.value = true;
}
watch(
  () => props.preview.thumb,
  () => {
    thumbFailed.value = false;
  },
);

/** A link that resolved to video or audio bytes. Keyed on `kind` alone: a stale descriptor may
 *  still carry a `src`, which the server answers with a 404. */
const isMediaFile = computed(
  () => props.preview.kind === 'video' || props.preview.kind === 'audio',
);

/**
 * The last path segment, decoded: these records have no title or siteName, so `heading` would be
 * the hostname.
 */
const mediaName = computed(() => {
  try {
    const path = new URL(props.preview.url).pathname;
    const last = path.slice(path.lastIndexOf('/') + 1);
    const name = last ? decodeURIComponent(last) : '';
    if (name) return name.length > 80 ? `${name.slice(0, 79)}…` : name;
  } catch {
    // Falls through to the heading.
  }
  return heading.value;
});

/** `mime` is read off the response by the server, not guessed from the extension. */
const mediaTypeLabel = computed(() => {
  const noun = props.preview.kind === 'video' ? 'Video' : 'Audio';
  const sub = props.preview.mime?.split('/')[1]?.split(';')[0]?.trim();
  return sub ? `${noun} · ${sub.toUpperCase()}` : noun;
});

/**
 * Just under 4:3: square and portrait images get the small chip; undeclared dimensions get the
 * hero. `twitter:card` is not consulted (sites declare `summary_large_image` beside a square
 * logo), nor `naturalWidth` (layout may not depend on bytes).
 */
const SQUARE_MAX_RATIO = 1.3;

const cardShape = computed<'hero' | 'square' | 'none'>(() => {
  if (textOnly.value || !props.preview.thumb || thumbFailed.value) return 'none';
  const w = props.preview.thumbWidth;
  const h = props.preview.thumbHeight;
  if (w && h && w / h < SQUARE_MAX_RATIO) return 'square';
  return 'hero';
});

/** False for formats the server cannot measure (ico, bmp); the box is reserved either way. */
const hasDimensions = computed(() => !!props.preview.thumbWidth && !!props.preview.thumbHeight);

/** Mirrors `.inline-image`'s `max-height` and `.dim-fallback`. */
const MAX_IMAGE_HEIGHT = 240;

/**
 * Null in a mosaic (the cell governs) and for an unmeasured image (`.dim-fallback`).
 * The height cap is applied as a width: `max-height` cannot bite until the natural width is known.
 * The column clamp is `.dim-reserve`'s `max-width`, not a CSS `min()`, which happy-dom drops.
 */
const reserveStyle = computed(() => {
  if (props.tiled || !hasDimensions.value) return null;
  const w = props.preview.thumbWidth!;
  const h = props.preview.thumbHeight!;
  return {
    // Fractional: `aspect-ratio` multiplies a rounding error by h / w, so a rounded sliver
    // overshoots the height cap. `Number()` drops the trailing zeros `toFixed` adds.
    width: `${Number(Math.min(w, MAX_IMAGE_HEIGHT * (w / h)).toFixed(3))}px`,
    aspectRatio: `${w} / ${h}`,
  };
});

/**
 * No `@error` handling on an inline image: a proxied `src` is byte-identical on re-delivery, so a
 * failure flag could never reset, and dropping `role`/`tabindex` would drop keyboard focus.
 * Nor is a failed inline image dropped as a card picture is: its URL text is hidden, so the
 * message would show nothing.
 */

/**
 * Focus moves to the iframe: `v-if` unmounts the focused button, which would drop focus to
 * `<body>`. `nextTick` because the iframe does not exist until the re-render; the card may
 * unmount in the same tick, hence `?.`.
 */
function play(): void {
  playing.value = true;
  void nextTick(() => embedEl.value?.focus());
}

// With the viewer off (chat.image_modal.enabled), an inline image is not a control.
const viewerEnabled = computed(() => settings.effective('chat.image_modal.enabled') === true);

/**
 * `alt=""` leaves a `role="button"` image with no accessible name. The filename keeps the
 * buttons of a mosaic distinct.
 */
const imageLabel = computed(() => {
  let name = '';
  try {
    name = decodeURIComponent(new URL(props.preview.url).pathname.split('/').pop() ?? '');
  } catch {
    // An unparseable URL contributes no filename.
  }
  return name ? `Open image: ${name}` : 'Open image';
});

/**
 * Not `@click.stop`: the modifier runs before the handler's guard, and with the viewer off the
 * swallowed tap is the row click that opens the message-actions sheet on touch.
 */
function onImageClick(e: MouseEvent): void {
  if (!viewerEnabled.value) return;
  e.stopPropagation();
  emit('activate');
}

/** Keyboard equivalent of the click. */
function activate(): void {
  if (!viewerEnabled.value) return;
  emit('activate');
}

/**
 * Modified clicks keep the browser default (new tab, new window). Propagation stops either way
 * so the click does not also open the message-actions sheet.
 */
function onMediaTitleClick(e: MouseEvent): void {
  e.stopPropagation();
  if (!viewerEnabled.value) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  emit('activate');
}
</script>

<style scoped>
.inline-image {
  max-width: 100%;
  /* Keeps one tall screenshot from pushing the conversation off screen. */
  max-height: 240px;
  /* Both `auto` so the image scales inside max-width/max-height; without `width: auto` a portrait
     image hits the height cap and keeps its attribute width. As author styles they also override
     the width/height attributes, so space is reserved by the wrapper. */
  width: auto;
  height: auto;
  object-fit: contain;
  border-radius: var(--radius-md);
  display: block;
}
/* In a mosaic the cell reserves the space. No wrapper box, so `.tile`'s clipping, rounding and
   overlay apply to the image directly. */
.dim-passthrough {
  display: contents;
}
/* Measured images get width and `aspect-ratio` inline from `reserveStyle`. */
.dim-reserve {
  display: block;
  /* `aspect-ratio` carries the height down with the width on a narrow viewport. */
  max-width: 100%;
  /* No fill: a panel-coloured box reads as a link-preview card. */
}
/* No dimensions from the server. 240px matches `.inline-image`'s `max-height` and
   `MAX_IMAGE_HEIGHT`. */
.dim-fallback {
  height: 240px;
}
/* Never scaled up: ico and bmp arrive as `kind: 'image'` with null dimensions, and a 16x16
   favicon would stretch to 240px. */
.inline-image.in-reserve {
  max-height: 100%;
  max-width: 100%;
  width: auto;
  height: auto;
}
.inline-image[role='button'] {
  cursor: pointer;
}
/* A video or audio link that is named, not played. Nothing is fetched, so its height is known
   at first paint. */
.card-file {
  align-items: center;
}
.media-reserve {
  position: relative;
}
.media-link {
  display: block;
  width: 100%;
  height: 100%;
}
/* `pointer-events: none`: the image or anchor underneath owns the click. */
.media-badge {
  position: absolute;
  inset: 0;
  margin: auto;
  width: 48px;
  height: 48px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--bg) 70%, transparent);
  border: 1px solid color-mix(in srgb, var(--fg) 25%, transparent);
  color: var(--fg);
  display: flex;
  align-items: center;
  justify-content: center;
  padding-left: 3px;
  pointer-events: none;
}
/* Decorative (`aria-hidden`): the title is the link. */
.file-badge {
  flex: none;
  width: 40px;
  height: 40px;
  border-radius: var(--radius-pill);
  border: 1px solid color-mix(in srgb, var(--fg) 25%, transparent);
  color: var(--fg);
  display: flex;
  align-items: center;
  justify-content: center;
  /* Optically centres the triangle glyph. */
  padding-left: 3px;
}

/* Undoes all four of `.inline-image`'s sizing declarations so the image fills its mosaic cell. */
.tile-item {
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  object-fit: cover;
}

.card {
  display: flex;
  gap: var(--space-4);
  align-items: flex-start;
  /* Not --bg-soft: that is the message row's hover fill, and the card would vanish on hover. */
  background: var(--embed-bg);
  border-radius: var(--radius-md);
  padding: var(--space-6);
}
/* Left rule on narrow viewports only: desktop already has a border beside the message column. */
@media (max-width: 768px) {
  .card {
    border-left: 3px solid var(--border);
    /* 3px of border plus this lands within a pixel of the other sides' padding. */
    padding-left: var(--space-5);
  }
}
/* Picture under the text, full width. In a row, the media's `width: 100%` basis beside
   `.card-text`'s 0% basis resolves the text to 0px wide. */
.card-column {
  flex-direction: column;
  gap: var(--space-3);
}
.card-text {
  /* `min-width: 0` lets a long unbroken title wrap instead of pushing the thumbnail off the card. */
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
/* Line clamps: the server's character limits (MAX_TITLE, MAX_DESCRIPTION) do not bound height. */

/* One font size across the UI (AGENTS.md); hierarchy is colour and weight. */
.card-title {
  color: var(--accent);
  font-weight: 600;
  text-decoration: none;
  overflow-wrap: anywhere;
  /* Sized to its text: stretched, the blank part of the anchor would swallow the row click that
     opens the message-actions sheet on touch. A long title still wraps and clamps. */
  align-self: flex-start;
  /* `line-clamp` only applies to a `-webkit-box`; an inline or block anchor ignores it. */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.card-title:hover {
  text-decoration: underline;
}
.card-desc {
  color: var(--fg-muted);
  /* `line-clamp` bounds lines, not a single token wider than the column. */
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
/* Text-only cards (`chat.link_previews.text_only`): the title in full, since it is what the card
   is for, and one line of description. The server's MAX_TITLE bounds the title's height. */
.card-text-only {
  padding: var(--space-4) var(--space-6);
}
.card-text-only .card-text {
  gap: 0;
}
.card-text-only .card-title {
  display: block;
}
.card-text-only .card-desc {
  -webkit-line-clamp: 1;
  line-clamp: 1;
}

/* A constant ratio (the og:image convention), never derived from `thumbWidth`/`thumbHeight`:
   a page's unverified claims must not set the card's height. `contain` so a 4:3 or portrait
   image is not cropped. No fill, so the letterbox is the card's own panel. */
.card-hero {
  aspect-ratio: 1200 / 630;
  /* No width cap here: the card's own cap (MessageAttachments) sizes it. A hero narrower than its
     card leaves a band of empty panel, and a height cap letterboxes a correctly-shaped image. */
  border-radius: var(--radius-md);
  overflow: hidden;
}
/* Scoped to the column: in a row, `width: 100%` beside `.card-text`'s 0% basis resolves the
   text to 0px wide. happy-dom applies no stylesheet, so no test covers this. */
.card-column .card-hero {
  width: 100%;
}
.card-hero-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}

/* A fixed box reserves its height before the image loads. */
.card-thumb {
  width: 72px;
  height: 72px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  flex: none;
}

/* 16:9 because an iframe replaces this element on the first click. The ratio is on the wrapper
   so the box exists before the thumbnail loads. */
/* Scoped to the column for the same reason as `.card-column .card-hero`. */
.card-video .card-media {
  width: 100%;
}
.card-media {
  position: relative;
  aspect-ratio: 16 / 9;
  border-radius: var(--radius-md);
  overflow: hidden;
  background: var(--bg);
}
.card-play {
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  background: none;
  cursor: pointer;
  position: relative;
}
/* Inset: `.card-media` is `overflow: hidden` and would clip an outer focus ring. */
.card-play:focus-visible {
  outline-offset: -3px;
}
.card-thumb-wide {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.play-badge {
  position: absolute;
  inset: 0;
  margin: auto;
  width: 48px;
  height: 48px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--bg) 70%, transparent);
  /* Without a thumbnail the fill sits on `.card-media`'s own `--bg` and is invisible; the border
     keeps the badge visible. */
  border: 1px solid color-mix(in srgb, var(--fg) 25%, transparent);
  color: var(--fg);
  display: flex;
  align-items: center;
  justify-content: center;
  /* Optically centres the triangle glyph. */
  padding-left: 3px;
}
.card-embed {
  width: 100%;
  height: 100%;
  border: none;
  display: block;
}
</style>
