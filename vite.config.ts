import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: { target: 'es2022', sourcemap: true },
  // Lets several dev servers run side by side without sharing a dependency cache.
  cacheDir: process.env.EMBER_VITE_CACHE || 'node_modules/.vite',
  server: { host: '127.0.0.1' },
})
