// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createRouter, createWebHistory, type Router } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';

import AppModal from '../components/AppModal.vue';
import MediaViewerModal from '../components/modals/MediaViewerModal.vue';
import ContextMenu from '../components/ContextMenu.vue';
import { useContextMenu } from './useContextMenu.js';
import { installOverlayHistory, resetOverlayHistoryForTest } from '../lib/overlayHistory.js';

const Page = { render: () => null };
let router: Router;

async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

beforeEach(async () => {
  setActivePinia(createPinia());
  resetOverlayHistoryForTest();
  router = createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/', component: Page },
      { path: '/buffer/:id', component: Page },
    ],
  });
  installOverlayHistory(router);
  await router.push('/');
  await router.push('/buffer/1');
});

afterEach(() => {
  router.options.history.destroy();
});

describe('a modal and the back button (#870)', () => {
  it('back asks the modal to close and stays on the page', async () => {
    const modal = mount(AppModal, { props: { title: 'whois' } });

    window.history.back();
    await settled();

    expect(modal.emitted('close')).toHaveLength(1);
    expect(router.currentRoute.value.path).toBe('/buffer/1');
    modal.unmount();
  });

  it('back asks the media viewer to close and stays on the page', async () => {
    const viewer = mount(MediaViewerModal, { props: { url: 'https://example.test/cat.png' } });

    window.history.back();
    await settled();

    expect(viewer.emitted('close')).toHaveLength(1);
    expect(router.currentRoute.value.path).toBe('/buffer/1');
    viewer.unmount();
  });

  it('back closes a menu before the modal it was opened over', async () => {
    const modal = mount(AppModal, { props: { title: 'whois' } });
    const menuHost = mount(ContextMenu, { attachTo: document.body });
    const menu = useContextMenu();
    menu.open([{ label: 'Ignore', onClick: () => {} }], 10, 10);
    await settled();
    expect(menu.state.open).toBe(true);

    window.history.back();
    await settled();

    expect(menu.state.open).toBe(false);
    expect(modal.emitted('close')).toBeUndefined();
    menuHost.unmount();
    modal.unmount();
  });

  it('closing the modal leaves one back press to the list', async () => {
    const modal = mount(AppModal, { props: { title: 'whois' } });
    modal.unmount();

    window.history.back();
    await settled();

    expect(router.currentRoute.value.path).toBe('/');
  });
});
