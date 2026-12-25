<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <RenderSegments :segments="segments" />
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { splitTextByTokens } from '../../utils/nickColor.js';
import { emojiFn } from '../../composables/useEmoji.js';
import RenderSegments from './RenderSegments.vue';

// Plain text with URLs linked and IRC formatting applied, for lines without
// nick coloring (motd, errors, part reasons, the topic bar).
const props = withDefaults(
  defineProps<{
    text?: string;
  }>(),
  { text: '' },
);

// emojiFn() makes this recompute once the emoji table loads.
const segments = computed(() => splitTextByTokens(props.text, null, null, null, emojiFn()));
</script>
