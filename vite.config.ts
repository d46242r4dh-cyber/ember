import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { execSync } from 'node:child_process'
import { fileURLToPath, URL } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))

// Shown in Settings, About, so that a problem report can say which build it came from.
function buildVersion(): string {
  const day = new Date().toISOString().slice(0, 10)
  try {
    const sha = execSync('git rev-parse --short HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
    return sha ? `${day} (${sha})` : day
  } catch {
    return day
  }
}
process.env.VITE_APP_VERSION ??= buildVersion()

export default defineConfig({
  base: './',
  plugins: [
    react(),
    VitePWA({
      // A new version waits until the person taps "Update", so nothing typed is lost to a reload.
      registerType: 'prompt',
      injectRegister: false,
      // The icons are already picked up by the precache patterns below.
      includeManifestIcons: false,
      manifest: {
        name: 'Ember',
        short_name: 'Ember',
        description:
          'Photograph meals to track calories, log workouts, follow your weight and goals, and read your own fitness band.',
        lang: 'en',
        start_url: './',
        scope: './',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#0b0e11',
        theme_color: '#151b21',
        categories: ['health', 'fitness'],
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Everything the app needs to open and work with no connection, the food and exercise
        // libraries included.
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,wasm,json}'],
        globIgnores: ['**/*.map'],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        navigateFallback: 'index.html',
        runtimeCaching: [
          {
            // Exercise pictures are fetched when first seen, then kept.
            urlPattern: /^https:\/\/raw\.githubusercontent\.com\/yuhonas\/free-exercise-db\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'exercise-images',
              expiration: { maxEntries: 400, maxAgeSeconds: 60 * 60 * 24 * 120 },
              cacheableResponse: { statuses: [200] },
            },
          },
        ],
      },
    }),
  ],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: { target: 'es2022', sourcemap: true },
  // Lets several dev servers run side by side without sharing a dependency cache.
  cacheDir: process.env.EMBER_VITE_CACHE || 'node_modules/.vite',
  server: { host: '127.0.0.1' },
})
