<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  A tile in the nick's colour (#607), or the IRCv3 metadata avatar, served by
  the media proxy and never the origin, on no background (#1315).
  A `mark` (#1180) is a glyph for a line whose nick is often not a person.
-->

<template>
  <span
    class="nick-avatar"
    :class="{
      interactive,
      metadata: fromMetadata,
      'mark-notice': mark === 'notice',
      'mark-server': mark === 'server',
    }"
    :style="{ background: fromMetadata ? 'transparent' : (color ?? undefined) }"
    :title="nick"
    role="img"
    :aria-label="nick"
    ><MegaphoneIcon
      v-if="mark === 'notice'"
      class="mark"
      :class="ink"
      aria-hidden="true"
    /><ServerIcon v-else-if="mark === 'server'" class="mark" :class="ink" aria-hidden="true" /><img
      v-else-if="src"
      :src="src"
      alt=""
      draggable="false"
      @error="onError"
    /><span v-else-if="initial" class="initial" :class="ink" aria-hidden="true">{{
      initial
    }}</span></span
  >
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { MegaphoneIcon, ServerIcon } from '@lucide/vue';
import { useNetworksStore } from '../../stores/networks.js';
import { sameNameLoose } from '../../utils/foldName.js';
import { useAvatarSetsStore } from '../../stores/avatarSets.js';
import { useNickColors } from '../../composables/useNickColors.js';
import { useDisplayNames } from '../../composables/useDisplayNames.js';
import { themeColor } from '../../lib/cssColor.js';
import { avatarInk } from '../../../../shared/avatarTiles.js';

const props = withDefaults(
  defineProps<{
    nick: string;
    networkId?: number | null;
    // Cursor only; the click handler arrives by attribute fallthrough.
    interactive?: boolean;
    // Undefined: guessed from the network's current nick, which is wrong for a
    // line sent under a nick since changed.
    self?: boolean;
    // A relay bot's envelope nick, someone on another network: no metadata avatar.
    plain?: boolean;
    mark?: 'notice' | 'server' | null;
  }>(),
  // Vue casts an absent Boolean prop to false, which would switch the guess off.
  { networkId: null, interactive: false, self: undefined, plain: false, mark: null },
);

const networks = useNetworksStore();
const avatarSets = useAvatarSetsStore();
const nicks = useNickColors();
const displayNames = useDisplayNames();

onMounted(() => {
  void avatarSets.ensureBuiltins();
});

const meta = computed(() =>
  props.plain || props.mark ? null : networks.metadataFor(props.networkId, props.nick),
);
const failed = ref(false);
watch(
  () => meta.value?.avatarUrl,
  () => {
    failed.value = false;
  },
);
const fromMetadata = computed(() => !!meta.value?.avatarUrl && !failed.value);

const isSelf = computed(() => {
  if (props.self !== undefined) return props.self;
  const own = props.networkId != null ? networks.states[props.networkId]?.nick : null;
  return sameNameLoose(props.networkId, own, props.nick);
});
const color = computed(() => {
  if (isSelf.value) return nicks.selfColorOn(props.networkId);
  return props.nick ? nicks.color(props.nick, props.plain ? null : props.networkId) : null;
});
// The colour is any CSS the user typed, so the browser resolves it. Null or
// unreadable falls back to the tile's own background, --bg-soft.
const ink = computed(() => avatarInk(themeColor(color.value) ?? themeColor('var(--bg-soft)')));

const src = computed(() => {
  if (fromMetadata.value) return meta.value!.avatarUrl as string;
  return props.nick ? avatarSets.tileFor(props.nick, ink.value) : null;
});
const initial = computed(() => {
  if (avatarSets.activeSet?.kind !== 'initial' || !props.nick) return null;
  const shown = props.plain ? null : displayNames.plainDisplayNameFor(props.networkId, props.nick);
  const first = Array.from(shown ?? props.nick)[0];
  return first ? first.toUpperCase() : null;
});

function onError(): void {
  if (fromMetadata.value) failed.value = true;
}
</script>

<style scoped>
.nick-avatar {
  display: inline-block;
  width: var(--avatar-size, 2.25em);
  height: var(--avatar-size, 2.25em);
  border-radius: var(--radius-md);
  overflow: hidden;
  flex-shrink: 0;
  background: var(--bg-soft);
  vertical-align: middle;
}
.nick-avatar img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.nick-avatar.interactive {
  cursor: pointer;
}
/* An exception to the one-font-size rule: the letter stands in for an image,
   so it scales with the tile. */
.nick-avatar .initial {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  font-size: calc(var(--avatar-size, 2.25em) * 0.5);
  font-weight: 600;
  line-height: 1;
  user-select: none;
}
.nick-avatar .initial.light,
.nick-avatar .mark.light {
  color: rgba(255, 255, 255, 0.85);
}
.nick-avatar .initial.dark,
.nick-avatar .mark.dark {
  color: rgba(28, 26, 30, 0.85);
}
/* Classed mark-*, not `notice`: a child component's root takes its parent's
   scoped rules, and MessageList has a `.notice`. */
.nick-avatar.mark-notice,
.nick-avatar.mark-server {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.nick-avatar .mark {
  --icon-size: calc(var(--avatar-size, 2.25em) * 0.5);
  vertical-align: 0;
}
</style>
