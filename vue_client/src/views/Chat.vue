<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <!-- First run (#300). Mounted above the shells so the flow survives the
       Desktop<->Mobile swap. -->
  <OnboardingFlow v-if="onboarding.isOpen" />
  <MobileChat v-if="isMobile" />
  <DesktopChat v-else />
</template>

<script setup lang="ts">
import { reactive } from 'vue';
import { useViewport } from '../composables/useViewport.js';
import { useOnboarding } from '../composables/useOnboarding.js';
import { useBufferRoute } from '../composables/useBufferRoute.js';
import DesktopChat from './DesktopChat.vue';
import MobileChat from './MobileChat.vue';
import OnboardingFlow from '../components/OnboardingFlow.vue';

const { isMobile } = useViewport();
// Bound here so the URL <-> active-buffer binding survives the Desktop<->Mobile
// swap.
useBufferRoute();
// reactive() so the composable's refs unwrap in the template.
const onboarding = reactive(useOnboarding());
</script>
