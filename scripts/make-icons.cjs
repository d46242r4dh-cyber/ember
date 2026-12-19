#!/usr/bin/env node
/*
 * Renders the app icon PNGs from public/favicon.svg with a headless browser.
 *
 *   node scripts/make-icons.cjs
 *
 * The PNGs are full-bleed squares (phones round the corners themselves), so the
 * rounded corners of the SVG are squared off before rendering.
 */
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')

const root = path.join(__dirname, '..', 'public')
const svg = fs.readFileSync(path.join(root, 'favicon.svg'), 'utf8').replace(' rx="112"', '')

const targets = [
  ['apple-touch-icon.png', 180],
  ['icons/icon-192.png', 192],
  ['icons/icon-512.png', 512],
  ['icons/maskable-512.png', 512],
]

async function main() {
  const browser = await chromium.launch()
  for (const [file, size] of targets) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 })
    await page.setContent(`<style>html,body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`)
    await page.screenshot({ path: path.join(root, file), clip: { x: 0, y: 0, width: size, height: size } })
    await page.close()
    console.log(`wrote public/${file}`)
  }
  await browser.close()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
