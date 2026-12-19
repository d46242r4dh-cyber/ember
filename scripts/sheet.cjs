#!/usr/bin/env node
/*
 * One picture of many screens, for a quick look across the whole app.
 *
 *   node scripts/sheet.cjs --base http://127.0.0.1:5173 --out /tmp/sheet.png \
 *     --routes '/today;/food;/train;/progress;/recover;/settings' --seed
 *
 * Each entry in --routes (separated by ';') is  [Caption=]/route[|step|step...]
 * where a step is one of
 *   click:Visible text        click the first element with this text
 *   click:css:SELECTOR        click a CSS selector
 *   fill:css:SELECTOR=value   type into a field
 *   wait:MS                   pause
 *   eval:JS                   run in the page
 *   query:a=b                 added to the address before '#' (dev fixtures use this)
 *
 * Options
 *   --seed | --bare   start from the sample data set, or from a profile and nothing else
 *   --light           light theme
 *   --full            whole scrolling page for each screen (capped at --max-height, default 2600)
 *   --cols N          screens per row (default 6)
 *   --zoom N          size of each screen in the sheet relative to the phone (default 0.75)
 *   --width N --height N   phone viewport (default 390 x 844)
 *
 * Prints console errors and failed requests per screen.
 */
const { chromium } = require('playwright')

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const name = key.slice(2)
    if (['seed', 'bare', 'light', 'full'].includes(name)) args[name] = true
    else args[name] = argv[++i]
  }
  return args
}

function parseEntry(entry) {
  let caption = null
  let rest = entry.trim()
  const eq = rest.indexOf('=')
  if (eq > 0 && !rest.slice(0, eq).includes('/') && !rest.slice(0, eq).includes('|')) {
    caption = rest.slice(0, eq)
    rest = rest.slice(eq + 1)
  }
  const [route, ...steps] = rest.split('|')
  return { caption: caption || rest, route, steps }
}

async function runStep(page, step) {
  const colon = step.indexOf(':')
  const kind = colon < 0 ? step : step.slice(0, colon)
  const value = colon < 0 ? '' : step.slice(colon + 1)
  if (kind === 'click') {
    const target = value.startsWith('css:') ? page.locator(value.slice(4)).first() : page.getByText(value, { exact: false }).first()
    await target.click({ timeout: 5000 })
    await page.waitForTimeout(350)
  } else if (kind === 'fill') {
    const eq = value.indexOf('=')
    const selector = value.slice(0, eq).replace(/^css:/, '')
    await page.locator(selector).first().fill(value.slice(eq + 1), { timeout: 5000 })
  } else if (kind === 'wait') {
    await page.waitForTimeout(Number(value))
  } else if (kind === 'eval') {
    await page.evaluate(value)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.base || !args.out || !args.routes) {
    console.error("usage: node scripts/sheet.cjs --base <origin> --out <file.png> --routes '/a;/b|click:Text' [--seed | --bare]")
    process.exit(2)
  }
  const width = Number(args.width || 390)
  const height = Number(args.height || 844)
  const zoom = Number(args.zoom || 0.75)
  const cols = Number(args.cols || 6)
  const maxHeight = Number(args['max-height'] || 2600)
  const base = args.base.replace(/\/$/, '')
  const entries = args.routes.split(';').filter((e) => e.trim()).map(parseEntry)

  const browser = await chromium.launch()
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: 'dark',
    isMobile: true,
    hasTouch: true,
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  let problems = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`console error: ${msg.text().slice(0, 300)}`)
  })
  page.on('pageerror', (err) => problems.push(`page error: ${err.message.slice(0, 300)}`))
  page.on('requestfailed', (req) => problems.push(`request failed: ${req.url().slice(0, 160)} ${req.failure()?.errorText ?? ''}`))

  if (args.seed || args.bare) {
    await page.goto(`${base}/#/dev/${args.bare ? 'bare' : 'seed'}`, { waitUntil: 'networkidle' })
    await page.waitForFunction(() => document.body.dataset.seeded === 'done', null, { timeout: 30000 })
  }
  if (args.light) await page.evaluate(() => localStorage.setItem('ember:theme', 'light'))

  const shots = []
  for (const [index, entry] of entries.entries()) {
    problems = []
    const query = entry.steps.filter((s) => s.startsWith('query:')).map((s) => s.slice(6))
    const search = [`shot=${index}`, ...query].join('&')
    try {
      await page.goto(`${base}/?${search}#${entry.route}`, { waitUntil: 'networkidle', timeout: 30000 })
      await page.evaluate(() => document.fonts.ready)
      await page.waitForTimeout(450)
      for (const step of entry.steps) if (!step.startsWith('query:')) await runStep(page, step)
      await page.waitForTimeout(250)
    } catch (error) {
      problems.push(`step failed: ${String(error.message).split('\n')[0]}`)
    }
    let clip
    if (args.full) {
      const total = await page.evaluate(() => document.documentElement.scrollHeight)
      clip = { x: 0, y: 0, width, height: Math.min(Math.max(total, height), maxHeight) }
    }
    const png = await page.screenshot(args.full ? { fullPage: true, clip } : {})
    shots.push({ caption: entry.caption, data: png.toString('base64'), problems })
    console.log(`${entry.caption}${problems.length ? `\n  ${problems.join('\n  ')}` : ''}`)
  }

  const sheet = await browser.newPage({ viewport: { width: Math.ceil(cols * (width * zoom + 12) + 12), height: 600 }, deviceScaleFactor: 1 })
  const cells = shots
    .map(
      (s) =>
        `<figure><figcaption>${s.caption.replace(/[<&]/g, ' ')}${s.problems.length ? ' <b>!</b>' : ''}</figcaption><img src="data:image/png;base64,${s.data}" width="${Math.round(width * zoom)}"></figure>`,
    )
    .join('')
  await sheet.setContent(
    `<style>body{margin:0;padding:6px;background:#3a3f45;font:600 12px/1.2 system-ui;color:#fff;display:grid;grid-template-columns:repeat(${cols},max-content);gap:12px;align-items:start}figure{margin:0}figcaption{padding:2px 0 4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:${Math.round(width * zoom)}px}b{color:#ff8a5c}img{display:block}</style>${cells}`,
  )
  await sheet.screenshot({ path: args.out, fullPage: true })
  await browser.close()
  console.log(`saved ${args.out}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
