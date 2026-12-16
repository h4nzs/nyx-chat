// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import packageJson from './package.json';

export default defineConfig({
  build: {
    format: 'file'
  },
  i18n: {
    defaultLocale: 'en',
    locales: ['en', 'id', 'es', 'pt-BR'],
    routing: {
      prefixDefaultLocale: false,
    }
  },
  integrations: [react()],
  vite: {
    plugins: [tailwindcss()],
    ssr: {
      noExternal: ['react-icons', 'react-icons/**']
    },
    define: {
      __APP_VERSION__: JSON.stringify(packageJson.version),
    },
  }
});
