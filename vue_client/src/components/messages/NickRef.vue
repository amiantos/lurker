<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <span
    class="nick-ref"
    :class="{ interactive }"
    :style="style"
    :title="displayName ? nick : undefined"
    ><span v-if="glyph" class="mode-glyph" :class="glyphClass">{{ glyph }}</span
    ><RenderSegments v-if="displayName" :segments="nameSegments" /><template v-else>{{
      nick
    }}</template></span
  >
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useNetworksStore } from '../../stores/networks.js';
import { sameNameLoose } from '../../utils/foldName.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useNickColors } from '../../composables/useNickColors.js';
import { useDisplayNames } from '../../composables/useDisplayNames.js';
import type { PrefixMode } from '../../../../shared/channelModes.js';
import { prefixClass, prefixOf } from '../../utils/memberPrefix.js';
import { formattingSegments } from '../../utils/nickColor.js';
import RenderSegments from './RenderSegments.vue';

const props = withDefaults(
  defineProps<{
    nick: string;
    // The mode glyph (#376) renders only when both are supplied.
    modes?: string[];
    showPrefix?: boolean;
    // The network's ISUPPORT PREFIX; null or absent falls back to ~&@%+.
    prefix?: readonly PrefixMode[] | null;
    // Cursor only (#238); the click handler arrives by attribute fallthrough.
    interactive?: boolean;
    // Undefined: guessed from the open buffer's network nick, which is wrong
    // for a nick shown from another network (a search hit's quote, #998).
    self?: boolean;
    // Absent: the open buffer's network.
    networkId?: number | null;
    // A relay bot's envelope nick, someone on another network who may share a
    // local nick's spelling: no display name or metadata colour.
    plain?: boolean;
  }>(),
  // Vue casts an absent Boolean prop to false, which would switch the guess off.
  { self: undefined },
);

const networks = useNetworksStore();
const buffers = useBuffersStore();
const settings = useSettingsStore();
const nicks = useNickColors();
const displayNames = useDisplayNames();

const glyph = computed(() => (props.showPrefix ? prefixOf(props.modes, props.prefix) : ''));

const networkId = computed(() => {
  if (props.networkId != null) return props.networkId;
  const key = networks.activeKey;
  const buf = key ? buffers.byKey(key) : null;
  return buf?.networkId ?? null;
});
const displayName = computed(() =>
  props.nick && !props.plain ? displayNames.displayNameFor(networkId.value, props.nick) : null,
);
const nameSegments = computed(() => formattingSegments(displayName.value ?? ''));
// With no class the glyph inherits the nick's colour (#1403).
const glyphClass = computed(() =>
  settings.effective('look.nick.mode_prefix_nick_color')
    ? ''
    : prefixClass(props.modes, props.prefix),
);

const isSelf = computed(() => {
  if (props.self !== undefined) return props.self;
  const key = networks.activeKey;
  const buf = key ? buffers.byKey(key) : null;
  const own = buf?.networkId != null ? networks.states[buf.networkId]?.nick : null;
  return sameNameLoose(buf?.networkId, own, props.nick);
});

const style = computed(() => {
  if (isSelf.value) return { color: nicks.selfColorOn(networkId.value) };
  const c = nicks.color(props.nick, props.plain ? null : networkId.value);
  return c ? { color: c } : null;
});
</script>

<style scoped>
.nick-ref {
  color: inherit;
}
.nick-ref.interactive {
  cursor: pointer;
}
.mode-glyph.mode-owner {
  color: var(--member-owner);
}
.mode-glyph.mode-admin {
  color: var(--member-admin);
}
.mode-glyph.mode-op {
  color: var(--member-op);
}
.mode-glyph.mode-halfop {
  color: var(--member-halfop);
}
.mode-glyph.mode-voice {
  color: var(--member-voice);
}
</style>
