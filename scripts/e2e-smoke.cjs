#!/usr/bin/env node
/*
 * End-to-end smoke test at phone size, against a built copy of the app.
 *
 *   npm run build && node scripts/serve-dist.cjs &
 *   node scripts/e2e-smoke.cjs --base http://127.0.0.1:4173/ember/
 *
 * It also runs against the published site. Nothing here needs a development build: the first
 * part goes through setup the way a new person would, the second uses "Look around with
 * sample data". Calls to AI services are answered by canned replies, never sent.
 *
 *   --shots DIR   save a screenshot at each stage
 *   --only NAME   run one part: setup | sample | meal | band | offline
 */
const { chromium } = require('playwright')
const path = require('node:path')
const fs = require('node:fs')

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const BASE = opt('base', 'http://127.0.0.1:4173/ember/').replace(/\/?$/, '/')
const SHOTS = opt('shots', '')
const ONLY = opt('only', '')
const LOCAL = /\/\/(127\.0\.0\.1|localhost)[:/]/.test(BASE)

let failures = 0
const check = (name, ok, extra = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? `  :: ${String(extra).slice(0, 200)}` : ''}`)
}

/** A canned answer in the shape Gemini returns, carrying `payload` as the model's JSON text. */
const geminiReply = (payload) =>
  JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(payload) }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    modelVersion: 'canned',
  })

/** The page of the part that is running, for a picture of where a failure happened. */
let current = null

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
/** What an AI service answers when a test has no canned reply for it. */
const refuseAi = (route) =>
  route.fulfill({ status: 400, headers: CORS, contentType: 'application/json', body: JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }) })

async function fresh(browser, ai = refuseAi, extra = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    reducedMotion: 'reduce',
    acceptDownloads: true,
    locale: 'en-GB',
    ...extra,
  })
  const page = await context.newPage()
  current = page
  const problems = []
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text().slice(0, 240)}`)
  })
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message.slice(0, 240)}`))
  // No request may reach an AI service from a test: every one is answered here.
  await context.route(/generativelanguage\.googleapis\.com|api\.groq\.com|openrouter\.ai/, (route) =>
    route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: CORS }) : ai(route),
  )
  return { context, page, problems }
}

const shot = async (page, name) => {
  if (!SHOTS) return
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
}
const field = (page, label) => page.getByLabel(label, { exact: true })
const go = async (page, route) => {
  await page.goto(`${BASE}#${route}`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(350)
}
const bodyText = (page) => page.evaluate(() => document.body.innerText)
/** True once the page shows text matching the pattern; screens load their code and data after the route changes. */
const seen = (page, pattern, timeout = 8000) =>
  page
    .waitForFunction(([source, flags]) => new RegExp(source, flags).test(document.body.innerText), [pattern.source, pattern.flags], { timeout })
    .then(() => true, () => false)

/** Elements that stick out past the sides of the screen (ones inside a sideways scroller are meant to). */
const tooWide = (page) =>
  page.evaluate(() => {
    const width = document.documentElement.clientWidth
    const found = []
    for (const el of document.querySelectorAll('#root *')) {
      const box = el.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      if (box.right <= width + 1 && box.left >= -1) continue
      let scroller = false
      for (let up = el.parentElement; up; up = up.parentElement) {
        const style = getComputedStyle(up)
        if (/auto|scroll/.test(style.overflowX) || style.position === 'fixed') scroller = true
      }
      if (scroller || getComputedStyle(el).position === 'fixed') continue
      found.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} "${(el.textContent || '').trim().slice(0, 24)}" ${Math.round(box.left)}..${Math.round(box.right)}`)
      if (found.length >= 4) break
    }
    return found
  })
const checkFits = async (page, name) => {
  const wide = await tooWide(page)
  check(`${name}: nothing is wider than the screen`, wide.length === 0, wide.join(' | '))
}

async function setup(browser) {
  const { context, page, problems } = await fresh(browser)
  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: 'Get started' }).click()
  await page.getByRole('radio', { name: 'Male', exact: true }).click()
  await field(page, 'Year of birth').fill('1996')
  await field(page, 'Height').fill('178')
  await field(page, 'Current weight').fill('86.4')
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('radio', { name: /^Active/ }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('radio', { name: /Lose weight/ }).click()
  await field(page, 'Target weight').fill('79')
  await field(page, 'Target weight').blur()
  await page.getByRole('radio', { name: /Steady/ }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  check('setup: plan shows a calorie target', /kcal/.test(await bodyText(page)))
  await shot(page, 'setup-plan')
  await page.getByRole('button', { name: 'Looks good' }).click()
  await page.getByRole('button', { name: 'Skip for now' }).click()
  await page.getByRole('button', { name: 'Save and open Ember' }).click()
  await page.getByRole('heading', { name: 'Today' }).waitFor({ timeout: 15000 })
  check('setup: lands on Today', page.url().endsWith('#/today'), page.url())
  await page.waitForTimeout(500)
  check('today: shows calories left', /kcal left/i.test(await bodyText(page)))
  await checkFits(page, 'today')
  await shot(page, 'today-new')

  // Weigh-in from the Log menu
  await page.getByRole('button', { name: 'Log', exact: true }).click()
  await page.getByText('Log weight', { exact: true }).click()
  await page.getByRole('button', { name: 'Save weight' }).waitFor()
  const weightField = page.locator('.sheet input').first()
  await weightField.fill('86.1')
  await page.getByRole('button', { name: 'Save weight' }).click()
  await page.waitForTimeout(600)
  // A second weigh-in on the same day replaces the first; a large jump would ask to confirm.
  check('weight: saved', /Saved 86\.1 kg/.test(await bodyText(page)), (await page.locator('.toast').allInnerTexts()).join(' | '))

  // A workout: start, add an exercise by search, log a set, finish
  await go(page, '/train')
  await page.getByRole('button', { name: 'Start workout' }).click()
  const empty = page.getByRole('button', { name: 'Start empty workout' })
  if (await empty.count()) await empty.click()
  await page.waitForURL(/train\/workout\//, { timeout: 10000 })
  await page.getByRole('button', { name: 'Add exercise' }).click()
  await page.getByLabel('Search exercises').fill('bench press')
  await page.waitForTimeout(500)
  await page.locator('.sheet .listrow').first().click()
  await page.waitForTimeout(500)
  const exercise = await page.locator('.train-ex__name').first().innerText()
  check('workout: exercise added from the catalogue', /bench/i.test(exercise), exercise)
  const inputs = page.locator('.train-set:not(.train-set--head) input')
  await inputs.nth(0).fill('60')
  await inputs.nth(1).fill('8')
  await inputs.nth(1).blur()
  await page.locator('.train-set__done').first().click()
  await page.waitForTimeout(300)
  check('workout: set ticked', (await page.locator('.train-set__done').first().getAttribute('aria-pressed')) === 'true')
  await shot(page, 'workout')
  await page.getByRole('button', { name: 'Finish workout' }).click()
  // With every set ticked the summary opens straight away; with open sets a question comes first.
  await page.waitForTimeout(500)
  const confirmFinish = page.locator('.dialog .btn--primary')
  if (await confirmFinish.count()) await confirmFinish.click()
  check('workout: summary after finishing', await seen(page, /Volume[\s\S]*480/i), (await bodyText(page)).slice(-160))
  await shot(page, 'workout-summary')

  await go(page, '/train')
  check('train: the finished workout is listed', await seen(page, /Barbell Bench Press|1 exercise|480/i), (await bodyText(page)).slice(0, 200))
  await checkFits(page, 'train')
  await go(page, '/progress')
  check('progress: opens with the goal', await seen(page, /79 kg/))
  await checkFits(page, 'progress')
  await shot(page, 'progress-new')
  await go(page, '/settings')
  check('settings: lists its sections', (await seen(page, /Photo estimates/)) && (await seen(page, /Data and backup/)))
  await checkFits(page, 'settings')
  await go(page, '/food')
  await checkFits(page, 'food')
  await shot(page, 'food-new')
  await go(page, '/recover')
  await checkFits(page, 'recover')
  await shot(page, 'recover-new')
  check('setup: no errors in the console', problems.filter((p) => !/Failed to load resource|net::ERR/.test(p)).length === 0, problems.join(' || '))
  await context.close()
}

async function sample(browser) {
  const { context, page, problems } = await fresh(browser)
  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: 'Look around with sample data' }).click()
  await page.getByRole('heading', { name: 'Today' }).waitFor({ timeout: 30000 })
  await page.waitForTimeout(600)
  const today = await bodyText(page)
  check('sample: Today shows meals and body figures', /Meals/.test(today) && /RECOVERY/i.test(today))
  await shot(page, 'today-sample')
  for (const [route, pattern] of [
    ['/progress', /Weight/],
    ['/train', /This week/i],
    ['/food', /Food/],
    ['/recover', /Recover/],
    ['/settings/data', /Export a backup/],
    ['/settings/ai', /Google Gemini/],
    ['/settings/about', /Not a medical device/],
  ]) {
    await go(page, route)
    check(`sample: ${route} renders`, await seen(page, pattern))
    await checkFits(page, `sample: ${route}`)
    await shot(page, `sample${route.replace(/\//g, '-')}`)
  }
  // Backup: the file downloads and names itself.
  await go(page, '/settings/data')
  await page.getByText('Export a backup', { exact: true }).click()
  // The sheet says what is in the file before it is handed over.
  const saveButton = page.getByRole('button', { name: /Save backup file|Download instead/ })
  await saveButton.waitFor({ timeout: 20000 })
  check('backup: the sheet lists what the file holds', /Backup ready/.test(await bodyText(page)) && /ember-backup-/.test(await bodyText(page)))
  await shot(page, 'backup-ready')
  const download = page.waitForEvent('download', { timeout: 20000 }).catch(() => null)
  await saveButton.click()
  const file = await download
  check('backup: a file is produced', Boolean(file) && /^ember-backup-\d{4}-\d{2}-\d{2}\.json$/.test(file.suggestedFilename()), file ? file.suggestedFilename() : 'no download')
  check('sample: no errors in the console', problems.filter((p) => !/Failed to load resource|net::ERR/.test(p)).length === 0, problems.join(' || '))
  await context.close()
}

/** A plate as the model would describe it, in the shape the app asks for. */
const PLATE = {
  is_food: true,
  title: 'Scrambled eggs on sourdough',
  items: [
    { name: 'Scrambled eggs', quantity: 3, unit: 'egg', grams: 150, kcal: 273, protein_g: 19, carbs_g: 2, fat_g: 21, fiber_g: 0, sugar_g: 1, sat_fat_g: 7, sodium_mg: 300, alcohol_g: 0, confidence: 0.9 },
    { name: 'Sourdough toast', quantity: 2, unit: 'slice', grams: 80, kcal: 198, protein_g: 7, carbs_g: 38, fat_g: 2, fiber_g: 2, sugar_g: 2, sat_fat_g: 0.4, sodium_mg: 380, alcohol_g: 0, confidence: 0.85 },
    { name: 'Butter', quantity: 10, unit: 'g', grams: 10, kcal: 72, protein_g: 0.1, carbs_g: 0, fat_g: 8, fiber_g: 0, sugar_g: 0, sat_fat_g: 5, sodium_mg: 60, alcohol_g: 0, confidence: 0.5 },
  ],
  assumptions: ['Three medium eggs, scrambled with a little butter'],
  questions: ['Was the toast buttered?'],
}
const TEST_KEY = 'AIza-smoke-test-not-a-real-key'
const GEMINI_MODELS = JSON.stringify({
  models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'].map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent', 'countTokens'] })),
})

/** Photo of a meal to a saved diary entry, with the AI service played by a canned answer. */
async function meal(browser) {
  const calls = []
  const { context, page, problems } = await fresh(browser, (route) => {
    const request = route.request()
    calls.push({ url: request.url(), key: request.headers()['x-goog-api-key'] || '', body: request.postData() || '' })
    if (/:generateContent/.test(request.url())) return route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: geminiReply(PLATE) })
    // The app first asks which models the key may use.
    if (/\/v1beta\/models\?/.test(request.url())) return route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: GEMINI_MODELS })
    return refuseAi(route)
  })
  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: 'Look around with sample data' }).click()
  await page.getByRole('heading', { name: 'Today' }).waitFor({ timeout: 15000 })

  // Without a key the photo flow says so instead of failing later.
  await page.getByRole('button', { name: 'Log', exact: true }).click()
  await page.getByText('Photograph a meal', { exact: true }).first().click()
  check('meal: without a key the app asks for one', await seen(page, /needs a free AI key/i))
  await shot(page, 'meal-no-key')

  await page.getByRole('button', { name: 'Set up a free key' }).click()
  check('meal: the way to a key leads to the settings page', await seen(page, /Services are tried from the top down/), page.url())
  await page.getByRole('button', { name: 'Set up' }).first().click()
  const keyField = page.getByLabel('API key').first()
  await keyField.fill(TEST_KEY)
  await keyField.blur()
  check('meal: the key is saved on the device', await seen(page, /saved and has not been checked yet|Ready/i))

  await go(page, '/today')
  await page.getByRole('button', { name: 'Log', exact: true }).click()
  await page.getByText('Photograph a meal', { exact: true }).first().click()
  const picture = await page.screenshot({ clip: { x: 0, y: 0, width: 320, height: 320 } })
  const chooser = page.waitForEvent('filechooser', { timeout: 15000 })
  await page.getByText('Choose from library', { exact: true }).click()
  await (await chooser).setFiles({ name: 'plate.png', mimeType: 'image/png', buffer: picture })
  const estimate = page.getByRole('button', { name: 'Estimate', exact: true })
  await estimate.waitFor({ timeout: 15000 })
  await page.getByLabel('Anything the photo cannot show?').fill('Eggs cooked in butter')
  await shot(page, 'meal-preview')
  await estimate.click()
  check('meal: the estimate opens for review', await seen(page, /Scrambled eggs[\s\S]*Sourdough toast[\s\S]*Butter/))
  await checkFits(page, 'meal editor')
  await shot(page, 'meal-editor')

  const sent = calls.filter((call) => /:generateContent/.test(call.url))
  check('meal: one request went to the service', sent.length === 1, calls.map((call) => call.url.replace(/^https:\/\/[^/]+/, '')).join(' , '))
  check('meal: the key travels in a header, not in the address', sent.every((call) => call.key === TEST_KEY && !call.url.includes(TEST_KEY)))
  check('meal: the photo and the note are in the request', sent.every((call) => /"inline_?[dD]ata"/.test(call.body) && call.body.includes('Eggs cooked in butter')), sent[0] ? sent[0].body.slice(0, 120) : '')
  check('meal: the photo is shrunk before it is sent', sent.every((call) => call.body.length < 1_500_000), sent[0] ? `${sent[0].body.length} bytes` : '')

  await page.getByRole('button', { name: 'Save meal' }).click()
  check('meal: saving confirms', await seen(page, /Scrambled eggs on sourdough[\s\S]*|saved|logged/i))
  await go(page, '/food')
  check('meal: the diary lists it with its calories', await seen(page, /Scrambled eggs on sourdough[\s\S]*5\d\d kcal/))
  await shot(page, 'meal-diary')
  check('meal: no errors in the console', problems.filter((p) => !/Failed to load resource|net::ERR/.test(p)).length === 0, problems.join(' || '))
  await context.close()
}

const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'

/** The band, played by the simulator built into the app, and what an iPhone without Bluetooth is told. */
async function band(browser) {
  const { context, page, problems } = await fresh(browser)
  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: 'Look around with sample data' }).click()
  await page.getByRole('heading', { name: 'Today' }).waitFor({ timeout: 30000 })
  await go(page, '/recover/band')
  // The sample data comes with a sample band, so the screen offers to reconnect it; a new profile gets "Try with".
  const simulated = /Try with a simulated band|Reconnect the simulated band/
  check('band: the band screen offers a simulated band', await seen(page, simulated))
  await checkFits(page, 'band: before connecting')
  await page.getByRole('button', { name: simulated }).click()
  check('band: the simulated band connects', (await seen(page, /Connected/, 30000)) && /Simulated band/.test(await bodyText(page)))
  check('band: live heart rate is shown', await seen(page, /HEART RATE, LIVE[\s\S]*\d+\s*bpm/i, 15000))
  await checkFits(page, 'band: connected')
  await shot(page, 'band-connected')
  await page.getByRole('button', { name: 'Trial download' }).click()
  check('band: a trial download saves a batch and confirms nothing', await seen(page, /The trial download worked\.[\s\S]*Nothing was confirmed to the band/, 60000))
  await shot(page, 'band-trial')
  await page.getByRole('button', { name: /^Sync (history|again)$/ }).click()
  check('band: a download shows progress', await seen(page, /Downloading/, 15000))
  check('band: the download finishes', await seen(page, /Downloaded .+ Sleep and recovery are updated\.|Already up to date\./, 240000))
  await checkFits(page, 'band: synced')
  await shot(page, 'band-synced')
  await go(page, '/recover')
  const recover = await bodyText(page)
  check('band: Recover shows recovery, strain and sleep', /RECOVERY/i.test(recover) && /STRAIN/i.test(recover) && /SLEEP/i.test(recover))
  await checkFits(page, 'band: /recover')
  await shot(page, 'band-recover')
  check('band: no errors in the console', problems.filter((p) => !/Failed to load resource|net::ERR/.test(p)).length === 0, problems.join(' || '))
  await context.close()

  // An iPhone: Safari without the Bluetooth extension, then the same site opened from the Home Screen.
  for (const [name, standalone, pattern] of [
    ['Safari without the extension', false, /Safari needs a free extension[\s\S]*Install beacio[\s\S]*Reload this page/],
    ['the Home Screen app', true, /Open Ember in Safari to reach your band[\s\S]*Open in Safari[\s\S]*keep separate data/],
  ]) {
    const phone = await fresh(browser, refuseAi, { userAgent: IPHONE_SAFARI })
    await phone.context.addInitScript((isStandalone) => {
      Object.defineProperty(Navigator.prototype, 'bluetooth', { get: () => undefined, configurable: true })
      Object.defineProperty(Navigator.prototype, 'standalone', { get: () => isStandalone, configurable: true })
    }, standalone)
    await phone.page.goto(BASE, { waitUntil: 'networkidle' })
    await phone.page.getByRole('button', { name: 'Look around with sample data' }).click()
    await phone.page.getByRole('heading', { name: 'Today' }).waitFor({ timeout: 30000 })
    await go(phone.page, '/recover/band')
    check(`band: ${name} is told what to do`, await seen(phone.page, pattern))
    await checkFits(phone.page, `band: ${name}`)
    await shot(phone.page, `band-iphone-${standalone ? 'home' : 'safari'}`)
    await phone.context.close()
  }
}

async function offline(browser) {
  const { context, page } = await fresh(browser)
  await page.goto(BASE, { waitUntil: 'networkidle' })
  const registered = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return false
    const registration = await Promise.race([navigator.serviceWorker.ready, new Promise((resolve) => setTimeout(() => resolve(null), 15000))])
    return Boolean(registration)
  })
  check('offline: service worker registered', registered)
  await page.waitForTimeout(5000)
  await context.setOffline(true)
  await page.reload()
  await page.waitForTimeout(1500)
  check('offline: the app opens with no connection', /Get started/.test(await bodyText(page)))
  await context.close()
}

;(async () => {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy
  const browser = await chromium.launch(!LOCAL && proxy ? { proxy: { server: proxy } } : {})
  const parts = { setup, sample, meal, band, offline }
  for (const [name, run] of Object.entries(parts)) {
    if (ONLY && ONLY !== name) continue
    try {
      await run(browser)
    } catch (error) {
      check(`${name}: ran to the end`, false, String(error.message).split('\n')[0])
      console.log(String(error.stack || error.message).split('\n').slice(0, 14).join('\n'))
      if (current) await shot(current, `fail-${name}`).catch(() => {})
    }
  }
  await browser.close()
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
  process.exit(failures ? 1 : 0)
})()

module.exports = { geminiReply }
