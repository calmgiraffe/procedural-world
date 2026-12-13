import { defineConfig } from 'vite';

// `base: './'` keeps every asset and worker URL relative, so dist/ can be
// served from any folder or static host.
export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
  },
  server: { port: 5173 },
});
