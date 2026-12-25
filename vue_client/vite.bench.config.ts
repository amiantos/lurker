// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Builds the standalone benchmark pages in bench/ (see bench/sidebar.ts) to
// bench-dist/, to be served as static files: `npm run bench:build`.

import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  root: fileURLToPath(new URL('./bench', import.meta.url)),
  base: './',
  plugins: [vue()],
  // BENCH_LIST=<file> builds the sidebar page over another copy of the buffer
  // list (an older one, say), to compare two builds side by side.
  // BENCH_MESSAGES=<file> does the same for the message list.
  resolve: {
    alias: [
      ...(process.env.BENCH_LIST
        ? [
            {
              find: '../src/components/buffers/BufferList.vue',
              replacement: resolve(process.env.BENCH_LIST),
            },
          ]
        : []),
      ...(process.env.BENCH_MESSAGES
        ? [
            {
              find: '../src/components/messages/MessageList.vue',
              replacement: resolve(process.env.BENCH_MESSAGES),
            },
          ]
        : []),
    ],
  },
  define: { APP_VERSION: JSON.stringify('bench') },
  build: {
    outDir: fileURLToPath(new URL('./bench-dist', import.meta.url)),
    emptyOutDir: true,
    // Readable function names in a profile.
    minify: false,
    rollupOptions: {
      input: ['sidebar', 'messages'].map((page) =>
        fileURLToPath(new URL(`./bench/${page}.html`, import.meta.url)),
      ),
    },
  },
});
