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
<template>
  <slot :row="row" />
</template>

<script setup lang="ts" generic="R">
defineProps<{ row: R }>();
defineSlots<{ default(props: { row: R }): unknown }>();
</script>
