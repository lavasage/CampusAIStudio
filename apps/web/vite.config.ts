import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { prototypePlugin } from './prototype-plugin.js';
import tailwindcss from '@tailwindcss/vite';

const webPort = Number.parseInt(process.env.WEB_PORT ?? '48130', 10);
const apiPort = Number.parseInt(process.env.API_PORT ?? '48150', 10);

export default defineConfig({
  plugins: [prototypePlugin(), react(), tailwindcss()],
  resolve: {
    alias: {
      '@campus-ai/shared': fileURLToPath(
        new URL('../../packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true,
      },
      '/health': {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true,
      },
    },
  },
});
