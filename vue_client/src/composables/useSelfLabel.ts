// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { ComputedRef } from 'vue';
import { computed } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { sameNameLoose } from '../utils/foldName.js';
import { prefixOf } from '../utils/memberPrefix.js';
import { isChannelTarget } from '../../../shared/channels.js';

export interface SelfLabelState {
  promptLabelNoModes: ComputedRef<string>;
  promptModes: ComputedRef<string>;
  awayLabel: ComputedRef<string>;
}

// Input prompt identity: [channel-prefix][nick](userModes), e.g. @bradleyroot(i).
// Nick and modes are separate so the prompt can mute the modes (#415).
export function useSelfLabel(): SelfLabelState {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();

  const active = computed(() => networks.activeBuffer);
  const buffer = computed(() => (networks.activeKey ? buffers.byKey(networks.activeKey) : null));

  const channelPrefix = computed(() => {
    const buf = buffer.value;
    if (!buf || buf.networkId == null || !isChannelTarget(buf.target)) return '';
    const nick = networks.states[buf.networkId]?.nick;
    if (!nick) return '';
    const me = buf.members.find((m) => sameNameLoose(buf.networkId, m.nick, nick));
    return prefixOf(me?.modes ?? [], networks.prefixFor(buf.networkId));
  });

  const promptLabelNoModes = computed(() => {
    const a = active.value;
    if (!a) return '—';
    const nick = networks.states[a.networkId]?.nick;
    if (!nick) return '—';
    return `${channelPrefix.value}${nick}`;
  });

  const promptModes = computed(() => {
    const a = active.value;
    if (!a || promptLabelNoModes.value === '—') return '';
    const modes = networks.states[a.networkId]?.userModes || '';
    return modes ? `(${modes})` : '';
  });

  const awayLabel = computed(() => {
    if (!active.value) return '';
    // `message` stays populated after /back, so gate on `active`.
    const away = networks.states[active.value.networkId]?.away;
    return away?.active && away.message ? `(${away.message})` : '';
  });

  return { promptLabelNoModes, promptModes, awayLabel };
}
