// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { watchEffect } from 'vue';
import { useRoute } from 'vue-router';
import { useBuffersStore } from '../stores/buffers.js';
import { useNetworksStore } from '../stores/networks.js';
import { useSettingsStore } from '../stores/settings.js';
import { useViewport } from './useViewport.js';
import { pageTitle } from '../lib/pageTitle.js';

// Keeps document.title naming the buffer on screen (#1462): the route's buffer,
// or networks.activeKey where the shells show that instead (a DM with no server
// id yet, and the desktop shell at `/`). Elsewhere activeKey lingers on the
// last-opened buffer.
// Names are opt-in (look.title.buffer_names, #1515). effective() answers off
// until the settings load, so a deep link never flashes a name.
export function usePageTitle(): void {
  const route = useRoute();
  const buffers = useBuffersStore();
  const networks = useNetworksStore();
  const settings = useSettingsStore();
  const { isMobile } = useViewport();

  watchEffect(() => {
    const named = settings.effective('look.title.buffer_names') === true;
    const raw = route.params.id;
    const id = typeof raw === 'string' && raw !== '' ? Number(raw) : NaN;
    const active = networks.activeKey ? buffers.byKey(networks.activeKey) : null;
    const idless = !!active && active.networkId != null && active.id == null;
    const shown =
      idless || (route.name === 'chat' && !isMobile.value)
        ? active
        : Number.isInteger(id)
          ? buffers.byId(id)
          : null;
    const buffer = named ? shown : null;
    const network = buffer?.networkId != null ? networks.networkById(buffer.networkId) : null;
    document.title = pageTitle(route.name, buffer, network?.name ?? null);
  });
}
