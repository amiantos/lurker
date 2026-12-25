<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div
    ref="overlayEl"
    class="lightbox"
    tabindex="-1"
    role="dialog"
    aria-modal="true"
    aria-label="Image viewer"
    @click.self="$emit('close')"
    @keydown.esc="$emit('close')"
    @keydown.left="onArrowKey($event, 'prev')"
    @keydown.right="onArrowKey($event, 'next')"
  >
    <div class="topbar">
      <div class="caption">
        <span v-if="filename" class="caption-name" :title="filename">{{ filename }}</span>
        <span v-if="count > 1" class="caption-count">{{ index + 1 }} / {{ count }}</span>
      </div>
      <div class="controls">
        <button
          v-if="kind === 'image'"
          class="control"
          type="button"
          :title="zoomControlLabel"
          :aria-label="zoomControlLabel"
          :disabled="loading || failed"
          @click="toggleZoomFromCenter"
        >
          <ZoomOutIcon v-if="isZoomed" />
          <ZoomInIcon v-else />
        </button>
        <button
          class="control"
          type="button"
          :class="{ copied: clipboard.isCopied() }"
          :title="clipboard.isCopied() ? 'copied' : 'copy link'"
          :aria-label="clipboard.isCopied() ? 'copied' : 'copy link'"
          @click="onCopyLink"
        >
          <CheckIcon v-if="clipboard.isCopied()" />
          <CopyIcon v-else />
        </button>
        <button
          class="control"
          type="button"
          title="open in browser"
          aria-label="open in browser"
          @click="openInBrowser"
        >
          <ExternalLinkIcon />
        </button>
        <button
          class="control"
          type="button"
          title="close"
          aria-label="close"
          @click="$emit('close')"
        >
          <XIcon />
        </button>
      </div>
    </div>

    <!-- Siblings of the stage: the stage owns pan/zoom pointer handling, which an arrow
         inside it would have to fight for its clicks. -->
    <button
      v-if="hasPrev"
      class="nav nav-prev"
      type="button"
      title="previous"
      aria-label="previous image"
      @click.stop="$emit('prev')"
    >
      <ChevronLeftIcon />
    </button>
    <button
      v-if="hasNext"
      class="nav nav-next"
      type="button"
      title="next"
      aria-label="next image"
      @click.stop="$emit('next')"
    >
      <ChevronRightIcon />
    </button>

    <div ref="stageEl" class="stage" @click.self="$emit('close')">
      <div v-if="failed" class="failed-card">
        <p class="empty">
          {{ failureMessage }}
          <button class="link" type="button" @click="openInBrowser">Open in browser.</button>
        </p>
      </div>
      <p v-else-if="loading" class="loading" aria-label="Loading">
        <LoaderCircleIcon class="icon-spin" />
      </p>

      <img
        v-if="kind === 'image'"
        ref="imageEl"
        v-show="!loading && !failed"
        class="image"
        :class="{
          'image--zoomed': isZoomed,
          'image--dragging': isDragging,
          'image--pinching': isPinching,
        }"
        :style="imageStyle"
        :src="displayUrl"
        referrerpolicy="no-referrer"
        alt=""
        draggable="false"
        @click.stop="onImageClick"
        @dragstart.prevent
        @load="onLoad"
        @error="onError"
        @pointerdown="onImagePointerDown"
        @pointermove="onImagePointerMove"
        @pointerup="onImagePointerEnd"
        @pointercancel="onImagePointerEnd"
        @lostpointercapture="onImagePointerEnd"
      />

      <!-- `playsinline`: without it iOS Safari moves the video into its native fullscreen
           player, out of the viewer. No autoplay, here or on audio: arrowing through a
           gallery would start a track on every keypress. -->
      <!-- loadedmetadata, not loadeddata: `preload="metadata"` never buffers a first
           frame, so without autoplay loadeddata never fires. -->
      <video
        v-else-if="kind === 'video'"
        v-show="!loading && !failed"
        class="video"
        :src="displayUrl"
        controls
        playsinline
        preload="metadata"
        @loadedmetadata="onLoad"
        @error="onError"
      ></video>

      <div v-else-if="kind === 'audio'" v-show="!loading && !failed" class="audio-card">
        <audio
          class="audio"
          :src="displayUrl"
          controls
          preload="metadata"
          @loadedmetadata="onLoad"
          @error="onError"
        ></audio>
      </div>

      <pre v-else-if="kind === 'text'" v-show="!loading && !failed" class="text">{{
        textContent
      }}</pre>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useCopyFeedback } from '../../composables/useCopyFeedback.js';
import { useBackCloses } from '../../composables/useBackCloses.js';
import { mediaKindForUrl, type MediaKind } from '../../utils/uploadHostMatch.js';
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from '@lucide/vue';

const LOAD_TIMEOUT_MS = 20_000;
// A huge file in a <pre> locks the tab, so only the head is shown.
const MAX_TEXT_CHARS = 200_000;
const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const MOVE_SLOP_PX = 6;
// Zoom used when the image's aspect already matches the stage, leaving nothing to fill.
const FILL_FALLBACK_ZOOM = 2;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 32;

const props = withDefaults(
  defineProps<{
    url: string;
    /** What "copy link" yields, when it differs from the rendered URL. */
    shareUrl?: string | null;
    /** The server's Content-Type verdict, when the opener had it. */
    kind?: MediaKind | null;
    // Gallery context (#547). All optional: a lone image is a gallery of one.
    filename?: string | null;
    index?: number;
    count?: number;
    hasPrev?: boolean;
    hasNext?: boolean;
  }>(),
  { kind: null, filename: null, index: 0, count: 1, hasPrev: false, hasNext: false },
);

const emit = defineEmits<{ close: []; prev: []; next: [] }>();
useBackCloses(() => emit('close'));

const clipboard = useCopyFeedback();

const loading = ref(true);
const failed = ref(false);
const displayUrl = ref(props.url);
const textContent = ref('');
const overlayEl = ref<HTMLElement | null>(null);
const imageEl = ref<HTMLImageElement | null>(null);
const stageEl = ref<HTMLElement | null>(null);
const loadTimer = ref<number | null>(null);
const scale = ref(MIN_ZOOM);
const panX = ref(0);
const panY = ref(0);
const isDragging = ref(false);
const isPinching = ref(false);
const suppressNextClick = ref(false);
const lastPointerType = ref<string | null>(null);

type Point = {
  x: number;
  y: number;
};

type ActivePointer = Point & {
  startX: number;
  startY: number;
};

type DragStart = {
  point: Point;
  panX: number;
  panY: number;
};

type PinchStart = {
  center: Point;
  distance: number;
  panX: number;
  panY: number;
  scale: number;
};

const activePointers = new Map<number, ActivePointer>();
let dragStart: DragStart | null = null;
let pinchStart: PinchStart | null = null;
let pinchOccurred = false;
let lastTap: { time: number; x: number; y: number } | null = null;

// The server's verdict when the opener had it, else the URL-extension guess. An
// unrecognised URL falls back to `image`, which fails into the "open in browser" card.
const kind = computed<MediaKind>(() => props.kind ?? mediaKindForUrl(props.url) ?? 'image');

const FAILURE_MESSAGES: Record<MediaKind, string> = {
  image: 'Failed to load image.',
  video: 'Failed to play video.',
  audio: 'Failed to play audio.',
  // Reading a .txt needs the host's CORS permission; images and video never do.
  text: 'Could not read this file — the host may not allow it.',
};
const failureMessage = computed(() => FAILURE_MESSAGES[kind.value]);

const isZoomed = computed(() => scale.value > MIN_ZOOM);
const zoomControlLabel = computed(() => (isZoomed.value ? 'zoom out' : 'zoom in'));
const imageStyle = computed(() => ({
  transform: `translate3d(${panX.value}px, ${panY.value}px, 0) scale(${scale.value})`,
}));

watch(
  () => props.url,
  (nextUrl) => {
    startLoading(nextUrl);
    // Otherwise the copied tick would show over a link the user has not copied.
    clipboard.reset();
  },
);

function onLoad(): void {
  clearLoadTimer();
  resetZoom();
  loading.value = false;
  failed.value = false;
}

function onError(): void {
  clearLoadTimer();
  resetZoom();
  loading.value = false;
  failed.value = true;
}

function startLoading(nextUrl: string): void {
  clearLoadTimer();
  displayUrl.value = nextUrl;
  loading.value = true;
  failed.value = false;
  textContent.value = '';
  resetZoom();
  loadTimer.value = window.setTimeout(onLoadTimeout, LOAD_TIMEOUT_MS);
  // No element fetches text, so it is fetched by hand.
  if (mediaKindForUrl(nextUrl) === 'text') void loadText(nextUrl);
}

/**
 * Reading a cross-origin file requires CORS, unlike rendering an <img> or <video>, so
 * off the `local` driver this depends on the host. A server proxy would be an SSRF
 * surface. A refusal lands on the "open in browser" card.
 */
async function loadText(url: string): Promise<void> {
  try {
    const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error(String(res.status));
    const body = await res.text();
    // The user may have arrowed on while this was in flight; drop a stale body.
    if (displayUrl.value !== url) return;
    textContent.value =
      body.length > MAX_TEXT_CHARS
        ? `${body.slice(0, MAX_TEXT_CHARS)}\n\n… truncated — open in browser for the rest.`
        : body;
    onLoad();
  } catch {
    if (displayUrl.value !== url) return;
    onError();
  }
}

function clearLoadTimer(): void {
  if (loadTimer.value == null) return;

  window.clearTimeout(loadTimer.value);
  loadTimer.value = null;
}

function onLoadTimeout(): void {
  loadTimer.value = null;
  displayUrl.value = '';
  loading.value = false;
  failed.value = true;
  resetZoom();
}

// A focused media element keeps left/right for seeking.
function onArrowKey(event: KeyboardEvent, direction: 'prev' | 'next'): void {
  const tag = (event.target as HTMLElement | null)?.tagName;
  if (tag === 'VIDEO' || tag === 'AUDIO') return;
  event.preventDefault();
  // Branched because defineEmits' overloads don't narrow a union.
  if (direction === 'prev') emit('prev');
  else emit('next');
}

function openInBrowser(): void {
  window.open(props.url, '_blank', 'noopener,noreferrer');
  emit('close');
}

// Does not close the viewer, unlike openInBrowser: links are copied while walking a gallery.
function onCopyLink(): void {
  // The absolute share address: a relative path is not a usable link.
  const target = props.shareUrl || props.url;
  let absolute = target;
  try {
    absolute = new URL(target, window.location.href).href;
  } catch {
    // Unparseable: copy it as-is.
  }
  void clipboard.copy(absolute);
}

function toggleZoomFromCenter(): void {
  const center = stageCenterPoint();
  if (center == null) return;

  toggleZoom(center);
}

function onImageClick(event: MouseEvent): void {
  if (loading.value || failed.value) return;
  if (lastPointerType.value === 'touch') return;
  if (suppressNextClick.value) {
    suppressNextClick.value = false;
    return;
  }

  const point = pointFromClient(event.clientX, event.clientY);
  if (point == null) return;

  toggleZoom(point);
}

function toggleZoom(point: Point): void {
  if (isZoomed.value) {
    resetZoom();
    return;
  }

  zoomAt(point, fillTarget());
}

// The scale at which the contain-fitted image covers the stage on both axes.
// offsetWidth/Height are the fit size; a transform never changes them.
function coverScale(): number {
  const stage = stageEl.value;
  const image = imageEl.value;
  if (stage == null || image == null || image.offsetWidth === 0 || image.offsetHeight === 0)
    return MIN_ZOOM;

  return Math.max(stage.clientWidth / image.offsetWidth, stage.clientHeight / image.offsetHeight);
}

function fillTarget(): number {
  const cover = coverScale();
  return clamp(cover > MIN_ZOOM + 0.01 ? cover : FILL_FALLBACK_ZOOM, MIN_ZOOM, MAX_ZOOM);
}

function zoomAt(point: Point, nextScale: number): void {
  // A tap/button zoom is a pinch with both fingers at the same point.
  const nextPan = anchoredPan({
    fromCenter: point,
    toCenter: point,
    fromPanX: panX.value,
    fromPanY: panY.value,
    fromScale: scale.value,
    toScale: nextScale,
  });

  applyTransform(nextScale, nextPan.x, nextPan.y);
}

function applyTransform(nextScale: number, nextPanX: number, nextPanY: number): void {
  const clampedScale = clamp(nextScale, MIN_ZOOM, MAX_ZOOM);
  const clampedPan = clampPan(nextPanX, nextPanY, clampedScale);

  scale.value = clampedScale;
  panX.value = clampedPan.x;
  panY.value = clampedPan.y;
}

function resetZoom(): void {
  activePointers.clear();
  dragStart = null;
  pinchStart = null;
  pinchOccurred = false;
  lastTap = null;
  isDragging.value = false;
  isPinching.value = false;
  suppressNextClick.value = false;
  scale.value = MIN_ZOOM;
  panX.value = 0;
  panY.value = 0;
}

function beginDrag(clientX: number, clientY: number): void {
  dragStart = {
    point: { x: clientX, y: clientY },
    panX: panX.value,
    panY: panY.value,
  };
  isDragging.value = true;
}

function onImagePointerDown(event: PointerEvent): void {
  if (loading.value || failed.value) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;

  lastPointerType.value = event.pointerType;
  activePointers.set(event.pointerId, {
    x: event.clientX,
    y: event.clientY,
    startX: event.clientX,
    startY: event.clientY,
  });

  try {
    imageEl.value?.setPointerCapture(event.pointerId);
  } catch {
    // The pointer may already be gone on fast touch sequences.
  }

  if (activePointers.size === 2) {
    startPinch();
    event.preventDefault();
    return;
  }

  if (isZoomed.value) beginDrag(event.clientX, event.clientY);
}

function onImagePointerMove(event: PointerEvent): void {
  const activePointer = activePointers.get(event.pointerId);
  if (activePointer == null) return;

  activePointer.x = event.clientX;
  activePointer.y = event.clientY;
  if (pointerMoved(activePointer)) suppressNextClick.value = true;

  if (activePointers.size >= 2) {
    updatePinch();
    event.preventDefault();
    return;
  }

  // Below the slop threshold the gesture is a click (toggle zoom); panning would nudge
  // the image before the click resets it.
  if (dragStart != null && isZoomed.value && pointerMoved(activePointer)) {
    const nextPanX = dragStart.panX + event.clientX - dragStart.point.x;
    const nextPanY = dragStart.panY + event.clientY - dragStart.point.y;
    applyTransform(scale.value, nextPanX, nextPanY);
    event.preventDefault();
  }
}

function onImagePointerEnd(event: PointerEvent): void {
  const ending = activePointers.get(event.pointerId);
  if (ending == null) return;

  const wasTap =
    event.pointerType === 'touch' &&
    activePointers.size === 1 &&
    !pinchOccurred &&
    !pointerMoved(ending);

  activePointers.delete(event.pointerId);
  releasePointer(event.pointerId);

  if (activePointers.size >= 2) {
    startPinch();
    return;
  }

  pinchStart = null;
  isPinching.value = false;

  if (activePointers.size === 1 && isZoomed.value) {
    const remainingPointer = Array.from(activePointers.values())[0];
    beginDrag(remainingPointer.x, remainingPointer.y);
    return;
  }

  dragStart = null;
  isDragging.value = false;
  pinchOccurred = false;
  // A stale flag would swallow the first mouse click on a hybrid device.
  if (event.pointerType === 'touch') suppressNextClick.value = false;

  if (wasTap) handleTap(event);
}

function handleTap(event: PointerEvent): void {
  const point = pointFromClient(event.clientX, event.clientY);
  if (point == null) return;

  const isDoubleTap =
    lastTap != null &&
    event.timeStamp - lastTap.time < DOUBLE_TAP_MS &&
    Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < DOUBLE_TAP_SLOP_PX;

  if (isDoubleTap) {
    lastTap = null;
    toggleZoom(point);
    return;
  }

  lastTap = { time: event.timeStamp, x: event.clientX, y: event.clientY };
}

function startPinch(): void {
  const points = Array.from(activePointers.values());
  if (points.length < 2) return;

  pinchStart = {
    center: pointFromClientPairCenter(points[0], points[1]),
    distance: distanceBetween(points[0], points[1]),
    panX: panX.value,
    panY: panY.value,
    scale: scale.value,
  };
  dragStart = null;
  isDragging.value = false;
  isPinching.value = true;
  pinchOccurred = true;
  suppressNextClick.value = true;
}

function updatePinch(): void {
  if (pinchStart == null || pinchStart.distance <= 0) return;

  const points = Array.from(activePointers.values());
  if (points.length < 2) return;

  const nextDistance = distanceBetween(points[0], points[1]);
  const nextCenter = pointFromClientPairCenter(points[0], points[1]);
  const nextScale = pinchStart.scale * (nextDistance / pinchStart.distance);
  const nextPan = anchoredPan({
    fromCenter: pinchStart.center,
    toCenter: nextCenter,
    fromPanX: pinchStart.panX,
    fromPanY: pinchStart.panY,
    fromScale: pinchStart.scale,
    toScale: nextScale,
  });

  applyTransform(nextScale, nextPan.x, nextPan.y);

  // Past the scale limits, re-anchor to the clamped state so reversing responds at once.
  if (nextScale > MAX_ZOOM || nextScale < MIN_ZOOM) {
    pinchStart = {
      center: nextCenter,
      distance: nextDistance,
      panX: panX.value,
      panY: panY.value,
      scale: scale.value,
    };
  }
}

function anchoredPan(args: {
  fromCenter: Point;
  toCenter: Point;
  fromPanX: number;
  fromPanY: number;
  fromScale: number;
  toScale: number;
}): Point {
  const stageCenter = stageCenterPoint();
  if (stageCenter == null) return { x: panX.value, y: panY.value };

  const clampedScale = clamp(args.toScale, MIN_ZOOM, MAX_ZOOM);
  const localX = (args.fromCenter.x - stageCenter.x - args.fromPanX) / args.fromScale;
  const localY = (args.fromCenter.y - stageCenter.y - args.fromPanY) / args.fromScale;

  return {
    x: args.toCenter.x - stageCenter.x - localX * clampedScale,
    y: args.toCenter.y - stageCenter.y - localY * clampedScale,
  };
}

function clampPan(nextPanX: number, nextPanY: number, nextScale: number): Point {
  const stage = stageEl.value;
  const image = imageEl.value;
  if (stage == null || image == null || nextScale <= MIN_ZOOM) return { x: 0, y: 0 };

  const maxPanX = Math.max(0, (image.offsetWidth * nextScale - stage.clientWidth) / 2);
  const maxPanY = Math.max(0, (image.offsetHeight * nextScale - stage.clientHeight) / 2);

  return {
    x: clamp(nextPanX, -maxPanX, maxPanX),
    y: clamp(nextPanY, -maxPanY, maxPanY),
  };
}

function pointFromClient(clientX: number, clientY: number): Point | null {
  const stage = stageEl.value;
  if (stage == null) return null;

  const rect = stage.getBoundingClientRect();
  return {
    x: clientX - rect.left,
    y: clientY - rect.top,
  };
}

function pointFromClientPairCenter(first: Point, second: Point): Point {
  const center = pointFromClient((first.x + second.x) / 2, (first.y + second.y) / 2);
  return center ?? { x: 0, y: 0 };
}

function stageCenterPoint(): Point | null {
  const stage = stageEl.value;
  if (stage == null) return null;

  return {
    x: stage.clientWidth / 2,
    y: stage.clientHeight / 2,
  };
}

function distanceBetween(first: Point, second: Point): number {
  return Math.hypot(first.x - second.x, first.y - second.y);
}

function pointerMoved(pointer: ActivePointer): boolean {
  return Math.hypot(pointer.x - pointer.startX, pointer.y - pointer.startY) > MOVE_SLOP_PX;
}

function releasePointer(pointerId: number): void {
  try {
    if (imageEl.value?.hasPointerCapture(pointerId) === true)
      imageEl.value.releasePointerCapture(pointerId);
  } catch {
    // Capture is also released automatically on pointerup/pointercancel.
  }
}

function preventNativeTouchGesture(event: TouchEvent): void {
  // Other kinds need native touch: <video>/<audio> scrubbing and <pre> scrolling.
  if (kind.value !== 'image') return;
  if (event.touches.length > 1 || (isZoomed.value && event.touches.length > 0))
    event.preventDefault();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

onMounted(() => {
  overlayEl.value?.focus();
  // On the stage, so a pinch starting on the letterbox padding cannot page-zoom either.
  stageEl.value?.addEventListener('touchstart', preventNativeTouchGesture, { passive: false });
  stageEl.value?.addEventListener('touchmove', preventNativeTouchGesture, { passive: false });
  startLoading(props.url);
});

onBeforeUnmount(() => {
  stageEl.value?.removeEventListener('touchstart', preventNativeTouchGesture);
  stageEl.value?.removeEventListener('touchmove', preventNativeTouchGesture);
  clearLoadTimer();
});
</script>

<style scoped>
.lightbox {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  background: rgba(0, 0, 0, 0.84);
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: var(--space-4);
  padding: var(--space-7);
  outline: none;
  animation: lightbox-fade-in 100ms ease-out;
}

.topbar {
  grid-column: 1;
  grid-row: 1;
  width: 100%;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  padding-top: env(safe-area-inset-top);
  padding-right: env(safe-area-inset-right);
  z-index: 1;
}

/* Not space-between on .topbar: with no caption the controls stay hard right. */
.caption {
  margin-right: auto;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: var(--space-4);
  padding-left: var(--space-2);
  color: var(--fg-muted);
}
.caption-name {
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.caption-count {
  white-space: nowrap;
}

/* Centred on the overlay, not the stage, so the arrows hold still across aspect ratios. */
.nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  z-index: 1;
  background: rgba(0, 0, 0, 0.45);
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  font-size: var(--icon-lg);
  padding: var(--space-6) var(--space-5);
}
.nav:hover {
  color: var(--fg);
}
.nav-prev {
  left: var(--space-4);
}
.nav-next {
  right: var(--space-4);
}
.controls {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.control {
  background: none;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  font-size: var(--icon-lg);
  padding: var(--space-2) var(--space-4);
}
.control.copied,
.control.copied:hover:not(:disabled) {
  color: var(--good);
}
.control:hover:not(:disabled) {
  color: var(--accent);
}
/* Beats the scoped .control { cursor: pointer }. */
.control:disabled {
  cursor: not-allowed;
}

.stage {
  grid-column: 1;
  grid-row: 2;
  width: 100%;
  height: 100%;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  overscroll-behavior: contain;
  touch-action: none;
}
.image {
  display: block;
  width: auto;
  height: auto;
  max-width: 92vw;
  max-height: 100%;
  object-fit: contain;
  cursor: zoom-in;
  touch-action: none;
  transform-origin: center center;
  transition: transform 120ms ease-out;
  user-select: none;
  -webkit-touch-callout: none;
  -webkit-user-drag: none;
}
.video {
  display: block;
  max-width: 92vw;
  max-height: 100%;
  /* Keeps a portrait clip in a landscape stage from being a sliver. */
  min-width: min(320px, 92vw);
  background: #000;
}

.audio-card {
  padding: var(--space-6);
  width: min(480px, 92vw);
  background: var(--bg);
  border: 1px solid var(--border);
}
.audio {
  display: block;
  width: 100%;
}

.text {
  margin: 0;
  padding: var(--space-7);
  width: min(900px, 92vw);
  max-height: 100%;
  overflow: auto;
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--fg);
  font-family: var(--font-mono, monospace);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
  text-align: left;
}

.image--zoomed {
  cursor: zoom-out;
}
.image--dragging {
  cursor: grabbing;
}
/* A compositor layer only while zooming or panning. */
.image--zoomed,
.image--pinching {
  will-change: transform;
}
.image--dragging,
.image--pinching {
  transition: none;
}
@media (pointer: coarse) {
  .image {
    cursor: default;
  }
}
.loading,
.empty {
  margin: 0;
  color: rgba(255, 255, 255, 0.78);
  text-align: center;
}
.loading {
  font-size: var(--icon-lg);
}
.failed-card {
  width: min(520px, 92vw);
  background: var(--bg);
  border: 1px solid var(--accent);
  padding: var(--space-9);
}
.empty {
  color: var(--fg);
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
.link:focus-visible {
  color: var(--accent);
  outline: 1px solid var(--accent);
  outline-offset: 2px;
}

@keyframes lightbox-fade-in {
  from {
    opacity: 0;
    transform: scale(0.9);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
</style>
