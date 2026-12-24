import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const root = import.meta.dirname
const backend = 'http://127.0.0.1:3000'

/** Admin Web UI. `bun run build:web` emits to `dist/web/` (served by the Docker runtime and Workers Static Assets). */
export default defineConfig({
  root,
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@web': path.resolve(root, 'src') } },
  build: { outDir: path.resolve(root, '../dist/web'), emptyOutDir: true, sourcemap: false },
  server: {
    port: 5173,
    proxy: { '/api': backend, '/webhooks': backend, '/healthz': backend }
  }
})
