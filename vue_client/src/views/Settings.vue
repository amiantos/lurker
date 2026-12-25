<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  Settings shell: category sidebar plus one pane, chosen by /settings/:category.
-->

<template>
  <div class="settings-page">
    <header class="bar">
      <RouterLink :to="chatEntry" class="back">← back</RouterLink>
      <h1>settings</h1>
    </header>

    <p v-if="error" class="error">{{ error }}</p>

    <div class="body">
      <SettingsSidebar
        :active-category-id="activeCategoryId"
        :visible-categories="visibleCategories"
        :appearance-subsections="appearanceSubsections"
        :active-appearance-subsection-id="activeAppearanceSubsectionId"
        @select-appearance-subsection="scrollToAppearanceSubsection"
      />

      <main class="content" ref="contentEl" @scroll="updateActiveAppearanceSubsection">
        <component
          v-if="activePaneComponent"
          :is="activePaneComponent"
          :category-id="activeCategoryId"
        />
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue';
import type { Component } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { canGoBack } from '../utils/routerBack.js';
import { useSettingsStore } from '../stores/settings.js';
import { useAuthStore } from '../stores/auth.js';
import { useConfigStore } from '../stores/config.js';
import { useSocket } from '../composables/useSocket.js';
import { CATEGORIES, GROUPS, REGISTRY, categoryVisible } from '../utils/settingsRegistry.js';
import SettingsSidebar from '../components/SettingsSidebar.vue';
import RegistryPane from '../components/settings-panes/RegistryPane.vue';
import AppearancePane from '../components/settings-panes/AppearancePane.vue';
import NotificationsPane from '../components/settings-panes/NotificationsPane.vue';
import HighlightsPane from '../components/settings-panes/HighlightsPane.vue';
import IgnoresPane from '../components/settings-panes/IgnoresPane.vue';
import AliasesPane from '../components/settings-panes/AliasesPane.vue';
import AccountPane from '../components/settings-panes/AccountPane.vue';
import ApiTokensPane from '../components/settings-panes/ApiTokensPane.vue';
import AuthorizedAppsPane from '../components/settings-panes/AuthorizedAppsPane.vue';
import UploadsPane from '../components/settings-panes/UploadsPane.vue';
import DataPane from '../components/settings-panes/DataPane.vue';
import DccPane from '../components/settings-panes/DccPane.vue';
import AboutPane from '../components/settings-panes/AboutPane.vue';
import BouncerPane from '../components/settings-panes/BouncerPane.vue';

useSocket();

const settings = useSettingsStore();
const auth = useAuthStore();
const config = useConfigStore();
const route = useRoute();
const router = useRouter();

// Captured once on entry: every settings category is its own push, so reading
// history.state.back at click time would walk back through categories. A
// hard-coded `/` would drop the buffer the chat URL names (#744).
// Settings-internal entries are rejected: after a reload state.back names the previous category.
const entryCandidate = canGoBack()
  ? (window.history.state as { back?: string } | null)?.back
  : null;
const chatEntry = entryCandidate && !entryCandidate.startsWith('/settings') ? entryCandidate : '/';

const error = ref('');

const BESPOKE_PANES: Record<string, Component> = {
  appearance: AppearancePane,
  notifications: NotificationsPane,
  highlights: HighlightsPane,
  ignores: IgnoresPane,
  aliases: AliasesPane,
  bouncer: BouncerPane,
  dcc: DccPane,
  account: AccountPane,
  'api-tokens': ApiTokensPane,
  'authorized-apps': AuthorizedAppsPane,
  uploads: UploadsPane,
  data: DataPane,
  about: AboutPane,
};

const visibleCategories = computed(() =>
  CATEGORIES.filter((c) =>
    categoryVisible(c, { isNode: config.isNode, features: config.features }),
  ),
);

const firstCategoryId = computed(() => visibleCategories.value[0]?.id || 'appearance');

const activeCategoryId = computed((): string => {
  const param = route.params.category;
  const id = Array.isArray(param) ? param[0] : param;
  if (id && visibleCategories.value.some((c) => c.id === id)) return id;
  return firstCategoryId.value;
});

const activePaneComponent = computed(() => {
  const cat = visibleCategories.value.find((c) => c.id === activeCategoryId.value);
  if (!cat) return null;
  if (cat.kind === 'bespoke') return BESPOKE_PANES[cat.id] || null;
  return RegistryPane;
});

interface SettingsSubsection {
  id: string;
  label: string;
}

const appearanceSubsections = computed<SettingsSubsection[]>(() => {
  const seen = new Set<string>();
  // Not registry groups: each section renders its own [data-setting-group] heading.
  const subsections: SettingsSubsection[] = [
    { id: 'message-layout', label: 'Message layout' },
    { id: 'themes', label: 'Themes' },
    { id: 'avatars', label: 'Avatars' },
  ];
  for (const opt of REGISTRY) {
    if (opt.category !== 'appearance') continue;
    const id = opt.group || '_';
    if (seen.has(id)) continue;
    seen.add(id);
    subsections.push({ id, label: GROUPS[id] || id });
  }
  return subsections;
});

// `config.checked` is a source, not only a guard: on a standalone box the
// edition does not change when it resolves, so nothing else would re-run this.
// `auth` needs no source: the router guard awaits fetchMe() before this view mounts.
watch(
  [() => route.params.category, activeCategoryId, () => config.checked],
  ([param, active], _old, onCleanup) => {
    // The category set can still change until the user and the edition are known.
    if (!auth.checked || !config.checked) return;
    if (param !== active) {
      router.replace({ name: 'settings', params: { category: active }, hash: route.hash });
    }
    onCleanup(() => {});
  },
  { immediate: true },
);

const contentEl = ref<HTMLElement | null>(null);
const activeAppearanceSubsectionId = ref<string>('');
// Held during a smooth anchor scroll so the scroll-spy does not step through every heading.
let pendingAppearanceSubsectionId = '';
let scrollSpyReleaseTimer: ReturnType<typeof setTimeout> | null = null;
// Already scrolled to by scrollToAppearanceSubsection; the hash watcher skips it.
let pendingGroupScrollId = '';

onMounted(() => {
  if (!settings.loaded) {
    settings.fetchAll().catch((e) => {
      error.value = e.message;
    });
  }
  nextTick(() => {
    updateActiveAppearanceSubsection();
  });
});

onBeforeUnmount(() => {
  clearPendingAppearanceSubsection();
});

// The panes share one scroll container, so scrollTop carries over between them.
// A hash is left to the hash watcher.
watch(activeCategoryId, async () => {
  await nextTick();
  if (route.hash) {
    updateActiveAppearanceSubsection();
    return;
  }
  const root = contentEl.value;
  if (root) root.scrollTop = 0;
  updateActiveAppearanceSubsection();
});

function updateActiveAppearanceSubsection() {
  if (activeCategoryId.value !== 'appearance') {
    clearPendingAppearanceSubsection();
    activeAppearanceSubsectionId.value = '';
    return;
  }

  const root = contentEl.value;
  if (!root) return;

  if (pendingAppearanceSubsectionId) {
    activeAppearanceSubsectionId.value = pendingAppearanceSubsectionId;
    releaseScrollSpyAfterScrollSettles();
    return;
  }

  const headings = Array.from(root.querySelectorAll<HTMLElement>('[data-setting-group]'));
  if (!headings.length) {
    clearPendingAppearanceSubsection();
    activeAppearanceSubsectionId.value = '';
    return;
  }

  const rootTop = root.getBoundingClientRect().top;
  const activationOffset = 24;
  let active = headings[0];

  for (const heading of headings) {
    const distanceFromTop = heading.getBoundingClientRect().top - rootTop;
    if (distanceFromTop <= activationOffset) {
      active = heading;
    } else {
      break;
    }
  }

  if (root.scrollTop + root.clientHeight >= root.scrollHeight - 2) {
    active = headings[headings.length - 1];
  }

  activeAppearanceSubsectionId.value = active.dataset.settingGroup || '';
}

function clearPendingAppearanceSubsection() {
  pendingAppearanceSubsectionId = '';
  if (scrollSpyReleaseTimer !== null) {
    clearTimeout(scrollSpyReleaseTimer);
    scrollSpyReleaseTimer = null;
  }
}

function holdActiveAppearanceSubsection(id: string) {
  pendingAppearanceSubsectionId = id;
  activeAppearanceSubsectionId.value = id;
  releaseScrollSpyAfterScrollSettles();
}

function releaseScrollSpyAfterScrollSettles() {
  if (scrollSpyReleaseTimer !== null) {
    clearTimeout(scrollSpyReleaseTimer);
  }
  scrollSpyReleaseTimer = setTimeout(() => {
    pendingAppearanceSubsectionId = '';
    scrollSpyReleaseTimer = null;
    updateActiveAppearanceSubsection();
  }, 120);
}

function scrollGroupIntoView(groupEl: HTMLElement) {
  const root = contentEl.value;
  if (!root) return;
  const rootRect = root.getBoundingClientRect();
  const groupRect = groupEl.getBoundingClientRect();
  const groupId = groupEl.dataset.settingGroup;
  if (groupId && activeCategoryId.value === 'appearance') holdActiveAppearanceSubsection(groupId);
  root.scrollTo({
    top: root.scrollTop + groupRect.top - rootRect.top - 12,
    behavior: 'smooth',
  });
}

async function scrollToAppearanceSubsection(id: string) {
  pendingGroupScrollId = id;
  await nextTick();
  const root = contentEl.value;
  if (!root) return;
  const groupEl = root.querySelector<HTMLElement>(`[data-setting-group="${CSS.escape(id)}"]`);
  if (groupEl) scrollGroupIntoView(groupEl);
}

// Two ticks let the pane swap and finish its first render.
watch(
  [() => route.params.category, () => route.hash],
  async ([, hash]) => {
    if (!hash) return;
    await nextTick();
    await nextTick();
    // The `#` is the URL fragment marker, not a channel sigil (#724).
    const target = hash.startsWith('#') ? hash.slice(1) : hash;
    const root = contentEl.value;
    if (!root) return;
    const settingEl = root.querySelector<HTMLElement>(`[data-setting-key="${CSS.escape(target)}"]`);
    if (settingEl) {
      settingEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      settingEl.classList.add('flash-target');
      setTimeout(() => settingEl.classList.remove('flash-target'), 1400);
      updateActiveAppearanceSubsection();
      return;
    }

    const groupEl = root.querySelector<HTMLElement>(`[data-setting-group="${CSS.escape(target)}"]`);
    if (groupEl) {
      if (target === pendingGroupScrollId) {
        pendingGroupScrollId = '';
        return;
      }
      scrollGroupIntoView(groupEl);
    }
  },
  { immediate: true },
);
</script>

<style scoped>
.settings-page {
  /* No position: fixed keyboard workaround: it janked, and iOS scrolls the
     page itself when an input is focused (#85). */
  height: 100dvh;
  display: flex;
  flex-direction: column;
}

/* Matches MobileChat.vue's .bar. */
.bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
  position: relative;
}
.bar h1 {
  /* Centred over the pane's readable column (70ch + 16px padding each side),
     starting at the sidebar's right edge. pointer-events: none keeps the back
     link clickable under it. */
  position: absolute;
  left: 14em;
  right: 0;
  margin: 0;
  padding: 0 16px;
  max-width: calc(70ch + 32px);
  text-align: center;
  pointer-events: none;
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  font-size: inherit;
  font-weight: 600;
}
@media (max-width: 720px) {
  .bar h1 {
    left: 0;
    padding: 0;
    max-width: none;
  }
}
.bar .back {
  color: var(--accent);
  text-decoration: none;
  /* Matches the 36px icon buttons that set MobileChat's .bar height. */
  min-height: 36px;
  display: inline-flex;
  align-items: center;
  padding: 0 4px;
}
.bar .back:hover {
  color: var(--fg);
}

.link {
  background: none;
  border: none;
  color: var(--accent);
  padding: 2px 6px;
  cursor: pointer;
  font: inherit;
}
.link:hover:not(:disabled) {
  color: var(--fg);
}
.link:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.link.danger {
  color: var(--bad);
}

.error {
  color: var(--bad);
  padding: 6px 12px;
  border-bottom: 1px solid var(--border);
  margin: 0;
}

.body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.content {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
}
@media (max-width: 720px) {
  .body {
    flex-direction: column;
  }
}

.content :deep(.flash-target) {
  animation: flash-target 1.4s ease-out;
}
@keyframes flash-target {
  0% {
    background: var(--bg-soft);
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  100% {
    background: transparent;
    box-shadow: inset 0 0 0 1px transparent;
  }
}
</style>
