<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!-- One row of the message list, with a render of its own so an arriving line does not redraw
     the rows above it (#1639). The slot's content must read the row through the slot's `row`,
     never the list's `v-for` variable: that makes the slot dynamic and every row redraws
     with the list. -->
<!-- `active` is computed here so a change of row redraws only the two rows it concerns. -->
<template>
  <slot :row="row" :active="active" />
</template>

<script lang="ts">
import type { InjectionKey, Ref } from 'vue';

export interface RowsInUse {
  hover: Ref<number | null>;
  focus: Ref<number | null>;
}
export const ROWS_IN_USE: InjectionKey<RowsInUse> = Symbol('rowsInUse');
</script>

<script setup lang="ts" generic="R">
import { computed, inject } from 'vue';

const props = defineProps<{ row: R; id?: number | null }>();
defineSlots<{ default(props: { row: R; active: boolean }): unknown }>();

const inUse = inject(ROWS_IN_USE, null);
const active = computed(
  () =>
    props.id != null &&
    !!inUse &&
    (inUse.hover.value === props.id || inUse.focus.value === props.id),
);
</script>
