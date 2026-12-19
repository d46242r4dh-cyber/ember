#!/usr/bin/env node
/*
 * Take a phone-sized screenshot of a running dev server.
 *
 *   node scripts/shot.cjs --url 'http://127.0.0.1:5173/#/today' --out /tmp/today.png
 *
 * Options
 *   --dark            emulate a phone set to dark mode (the app itself is dark by default;
 *                     for the light theme use --eval "document.documentElement.setAttribute('data-theme','light')")
 *   --full            capture the whole scrolling page instead of one screen
 *   --seed            load the demo data set first (opens #/dev/seed, then the url)
 *   --bare            start with a profile and no other data (empty states); every run starts
 *                     from an empty database, so one of --seed or --bare is needed to get past setup
 *   --width N         viewport width  (default 390)
 *   --height N        viewport height (default 844)
 *   --scale N         device scale factor (default 2)
 *   --wait MS         extra wait after load (default 500)
 *   --click 'text'    click the first element with this visible text before the shot (repeatable);
 *                     start with css: to click a CSS selector instead, e.g. --click 'css:[aria-label="Log"]'
 *   --eval 'js'       run this in the page before the shot
 *
 * Prints console errors and failed requests so a broken screen is obvious.
 */
const { chromium } = require('playwright')

function parseArgs(argv) {
  const args = { click: [] }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const name = key.slice(2)
    if (['dark', 'full', 'seed', 'bare'].includes(name)) args[name] = true
    else if (name === 'click') args.click.push(argv[++i])
    else args[name] = argv[++i]
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.url || !args.out) {
    console.error("usage: node scripts/shot.cjs --url <url> --out <file.png> [--full] [--seed | --bare] [--click 'text'] [--eval 'js']")
    process.exit(2)
  }
  const browser = await chromium.launch()
  const context = await browser.newContext({
    viewport: { width: Number(args.width || 390), height: Number(args.height || 844) },
    deviceScaleFactor: Number(args.scale || 2),
    colorScheme: args.dark ? 'dark' : 'light',
    isMobile: true,
    hasTouch: true,
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  const problems = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`console error: ${msg.text()}`)
  })
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`))
  page.on('requestfailed', (req) => problems.push(`request failed: ${req.url()} ${req.failure()?.errorText ?? ''}`))

  const origin = new URL(args.url).origin
  if (args.seed || args.bare) {
    await page.goto(`${origin}/#/dev/${args.bare ? 'bare' : 'seed'}`, { waitUntil: 'networkidle' })
    await page.waitForFunction(() => document.body.dataset.seeded === 'done', null, { timeout: 30000 })
  }
  await page.goto(args.url, { waitUntil: 'networkidle' })
  if (args.seed || args.bare) await page.reload({ waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)
  for (const text of args.click) {
    const target = text.startsWith('css:') ? page.locator(text.slice(4)).first() : page.getByText(text, { exact: false }).first()
    await target.click()
    await page.waitForTimeout(350)
  }
  if (args.eval) await page.evaluate(args.eval)
  await page.waitForTimeout(Number(args.wait || 500))
  await page.screenshot({ path: args.out, fullPage: Boolean(args.full) })
  await browser.close()
  for (const p of problems) console.log(p)
  console.log(`saved ${args.out}${problems.length ? ` (${problems.length} problem(s) above)` : ''}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
