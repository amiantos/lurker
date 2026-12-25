// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router.js';
import './assets/main.css';
import { installVisualViewport } from './composables/useVisualViewport.js';
import { preloadEmoji } from './composables/useEmoji.js';

installVisualViewport();

const app = createApp(App);
app.use(createPinia());
app.use(router);
app.mount('#app');

// Shortcodes render as literal text until the emoji table lands.
preloadEmoji();
