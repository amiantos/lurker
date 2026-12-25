<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->
<!--
  The standing facts about a buffer, as icons after its name in the topic bar
  (#422, #646).
-->
<template>
  <span v-if="items.length" class="status-icons">
    <component
      :is="item.icon"
      v-for="item in items"
      :key="item.key"
      role="img"
      :aria-label="item.label"
      ><title>{{ item.label }}</title></component
    >
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { BadgeCheckIcon, BellOffIcon, BellRingIcon, LockIcon, type LucideIcon } from '@lucide/vue';
import { useBuffersStore, type Buffer } from '../../stores/buffers.js';
import { useChannelNotifyStore } from '../../stores/channelNotify.js';
import { useFishTargetsStore } from '../../stores/fishTargets.js';
import { useIgnoresStore } from '../../stores/ignores.js';

const props = defineProps<{ buf: Buffer }>();

const buffers = useBuffersStore();
const channelNotify = useChannelNotifyStore();
const fishTargets = useFishTargetsStore();
const ignores = useIgnoresStore();

interface StatusItem {
  key: string;
  icon: LucideIcon;
  label: string;
}

const items = computed<StatusItem[]>(() => {
  const { networkId, target, kind } = props.buf;
  if (networkId == null) return [];
  const out: StatusItem[] = [];
  const account = kind === 'dm' ? buffers.knownAccountFor(networkId, target) : null;
  if (account) {
    out.push({ key: 'account', icon: BadgeCheckIcon, label: `Logged in as ${account}` });
  }
  if (fishTargets.hasKey(networkId, target)) {
    out.push({ key: 'fish', icon: LockIcon, label: 'Encrypted with a FiSH key' });
  }
  if (channelNotify.notifyAlways(networkId, target)) {
    out.push({ key: 'notify', icon: BellRingIcon, label: 'Always notify' });
  }
  if (ignores.bufferMutesUnread(networkId, target)) {
    out.push({ key: 'muted', icon: BellOffIcon, label: 'Muted' });
  }
  return out;
});
</script>

<style scoped>
/* Inline, not flex, so the icons keep a vertical-align against the baseline. */
.status-icons {
  /* Matches .topic-meta's gap in DesktopChat. */
  margin-left: calc(var(--space-4) + var(--space-2));
  color: var(--fg-muted);
}
/* The .lucide offset snapped to whole pixels: text and icon round to the pixel
   grid separately, so a fractional offset shifts a pixel with the bar's
   position. The first declaration is for a browser without round(). */
.status-icons :deep(svg) {
  vertical-align: var(--icon-valign);
  vertical-align: round(var(--icon-valign), 1px);
}
.status-icons :deep(svg + svg) {
  margin-left: var(--space-2);
}
</style>
