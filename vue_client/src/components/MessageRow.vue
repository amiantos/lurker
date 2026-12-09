<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!-- One row of the message list, as a component so it has a render of its
     own (#1639): a line arriving draws its row, and the rows above it are
     left alone. The row's markup stays in MessageList, handed in as the
     slot, so it keeps the list's helpers and its scoped styles.

     ⚠ That only holds while the slot's content names nothing from the
     list's `v-for`: it reads the row through the slot's own `row`. A
     reference to the loop's variable makes the slot a dynamic one, and
     every row draws again whenever the list does. -->
<!-- `active` is whether this is the row in use (the pointer over it, or
     the keyboard's focus in it), which the list says by the row's id. Worked
     out here so a change of row draws the two rows it concerns, and no
     other: the list's hover bar is drawn for an active row alone. -->
<template>
  <slot :row="row" :active="active" />
</template>

<script lang="ts">
import type { InjectionKey, Ref } from 'vue';

/** The ids of the rows in use: under the pointer, and holding the focus. */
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
