// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createRouter, createWebHistory, type Router } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';

const isMobile = ref(true);
vi.mock('./useViewport.js', () => ({
  useViewport: () => ({ isMobile, canHover: ref(false) }),
}));

import AppModal from '../components/AppModal.vue';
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

describe('a modal and the back button (#870)', () => {
  it('on a phone, back asks the modal to close and stays on the page', async () => {
    isMobile.value = true;
    const modal = mount(AppModal, { props: { title: 'whois' } });

    window.history.back();
    await settled();

    expect(modal.emitted('close')).toHaveLength(1);
    expect(router.currentRoute.value.path).toBe('/buffer/1');
    modal.unmount();
  });

  it('on a phone, closing the modal leaves one back press to the list', async () => {
    isMobile.value = true;
    const modal = mount(AppModal, { props: { title: 'whois' } });
    modal.unmount();
    await settled();

    window.history.back();
    await settled();

    expect(router.currentRoute.value.path).toBe('/');
  });

  it('on a desktop, back is still about the page', async () => {
    isMobile.value = false;
    const modal = mount(AppModal, { props: { title: 'whois' } });

    window.history.back();
    await settled();

    expect(modal.emitted('close')).toBeUndefined();
    expect(router.currentRoute.value.path).toBe('/');
    modal.unmount();
  });
});
