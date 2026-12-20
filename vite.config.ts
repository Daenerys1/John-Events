import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The settings site. `npm run build` puts it in dist/site, which the bot serves.
// For live editing: run the bot (npm run dev) and `npm run dev:web`, then open http://localhost:5173.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: '../dist/site', emptyOutDir: true },
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
      '/auth': 'http://localhost:3000',
    },
  },
});
