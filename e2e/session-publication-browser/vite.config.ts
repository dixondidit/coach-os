import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  root: path.dirname(fileURLToPath(import.meta.url)),
  // Astro uses the root node_modules/.vite; sharing it drops each other's optimized imports.
  cacheDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../node_modules/.vite-session-publication'),
  plugins: [react(), tailwindcss()],
  // The live-session views run against a stand-in RealtimeKit: no room, no network.
  resolve: { alias: { '@cloudflare/realtimekit-react': path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fakeRealtimeKit.tsx') } },
  server: { host: '127.0.0.1', port: 4397, strictPort: true },
});
