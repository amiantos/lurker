<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  A line of facts ("from Bot | libera | 4.0 KB | 2h ago") with dim separators.
  The separator's spaces are text so a copied line reads as rendered. The
  template has no whitespace between elements: Vue would condense it to a gap.
-->

<template>
  <span class="meta-line"
    ><template v-for="(p, i) in items" :key="i"
      ><span v-if="i > 0" class="sep">{{ ` ${META_SEPARATOR} ` }}</span
      ><span :class="[p.class, p.tone]">{{ p.text }}</span></template
    ></span
  >
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { META_SEPARATOR, metaParts, type MetaPart } from '../utils/metaLine.js';

const props = defineProps<{ parts: MetaPart[] }>();
const items = computed(() => metaParts(props.parts));
</script>

<style scoped>
.sep {
  color: var(--border);
}
.good {
  color: var(--good);
}
.bad {
  color: var(--bad);
}
</style>
