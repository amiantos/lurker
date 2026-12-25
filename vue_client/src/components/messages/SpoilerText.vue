<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <span
    class="spoiler"
    :class="{ revealed }"
    :style="wrapperStyle"
    :role="revealed ? undefined : 'button'"
    :tabindex="revealed ? undefined : 0"
    :aria-expanded="revealed ? undefined : 'false'"
    :aria-label="revealed ? undefined : 'Hidden spoiler, activate to reveal'"
    :title="revealed ? undefined : 'Hidden spoiler — click to reveal'"
    @click="reveal"
    @keydown.enter.prevent="reveal"
    @keydown.space.prevent="reveal"
    ><span class="spoiler-body" :style="bodyStyle" :aria-hidden="revealed ? undefined : 'true'">{{
      seg.text
    }}</span></span
  >
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import type { CSSProperties } from 'vue';
import type { RenderSegment } from '../../utils/nickColor.js';
import { ircColor, MONOSPACE_RUN_FONT } from '../../utils/nickColor.js';
import { useMircPalette } from '../../composables/useNickColors.js';

// An IRC spoiler run (fg === bg) drawn as a filled box. The text is aria-hidden
// until revealed so a screen reader doesn't read it aloud. Reveal is one-way.
const props = defineProps<{ seg: RenderSegment }>();

const mircPalette = useMircPalette();

const revealed = ref(false);
function reveal(e: Event): void {
  if (revealed.value) return;
  // Only while hidden: revealing must not also fire a clickable row's handler.
  e.stopPropagation();
  revealed.value = true;
}

// The sender's colour (mIRC slot or truecolour hex); null when fg is absent or
// out of range. `01,01` is painted black, not swapped for gray: ASCII art
// uses the same encoding for a solid block and the wire can't tell them apart.
const color = computed(() => {
  const fg = props.seg.fg;
  if (fg == null) return null;
  return ircColor(fg, mircPalette.value);
});

const wrapperStyle = computed<CSSProperties>(() => {
  const c = color.value;
  if (!c) {
    return revealed.value
      ? { background: 'color-mix(in srgb, var(--fg-muted) 22%, transparent)' }
      : {};
  }
  return revealed.value
    ? // Faint tint of the chosen colour so the affordance survives the reveal.
      { background: `color-mix(in srgb, ${c} 22%, transparent)` }
    : { background: c };
});

// Sets no colour: revealed text inherits the message colour so it is always
// readable. The sender's black or white would vanish against its own tint.
const bodyStyle = computed<CSSProperties>(() => {
  const s: CSSProperties = {};
  if (props.seg.bold) s.fontWeight = 'bold';
  if (props.seg.italic) s.fontStyle = 'italic';
  if (props.seg.monospace) s.fontFamily = MONOSPACE_RUN_FONT;
  const decos: string[] = [];
  if (props.seg.underline) decos.push('underline');
  if (props.seg.strike) decos.push('line-through');
  if (decos.length) s.textDecoration = decos.join(' ');
  return s;
});
</script>

<style scoped>
.spoiler {
  /* No horizontal padding or border-radius: an fg==bg run can be ASCII art
     filling a solid block, and either would break the monospace grid or notch
     its corners. Vertical padding on an inline doesn't change line-box height. */
  padding: var(--mirc-bg-bleed) 0;
  /* Fallback for segments without fg; the inline style overrides it. */
  background: var(--fg-muted);
  transition: background-color 0.1s ease;
}
.spoiler:not(.revealed) {
  cursor: pointer;
}
.spoiler:not(.revealed) .spoiler-body {
  color: transparent;
  /* A drag-select would reveal the text. */
  user-select: none;
}
/* Not on touch: sticky :hover would eat the first tap instead of revealing.
   `filter`, because the wrapper's inline background wins the cascade. */
@media (hover: hover) and (pointer: fine) {
  .spoiler:not(.revealed):hover {
    filter: brightness(1.2);
  }
}
.spoiler:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 1px;
}
</style>
