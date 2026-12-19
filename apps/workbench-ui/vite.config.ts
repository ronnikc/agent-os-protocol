// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  base: '/workbench/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../../dist/workbench-ui',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    sourcemap: false,
    target: 'es2022',
  },
});
