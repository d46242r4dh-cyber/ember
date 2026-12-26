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
 *   --only NAME   run one part: setup | sample | meal | describe | band | offline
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
  check('today: steps wait for a count', /STEPS[\s\S]*of 10,000[\s\S]*No count yet today/i.test(await bodyText(page)))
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

  // Hockey: a game logged afterwards from the Train tab, with the sheet's defaults (an hour that
  // just ended, so in the first hour after midnight it lands on yesterday)
  await page.getByRole('button', { name: /Log a game/ }).click()
  await page.getByRole('button', { name: 'Save game' }).click()
  await page.waitForURL(/train\/workout\//, { timeout: 10000 })
  check('hockey: a game is saved and opens', await seen(page, /Ice Hockey Game/), (await bodyText(page)).slice(0, 200))
  await shot(page, 'hockey-game')
  await go(page, '/train')
  check('hockey: the game is listed with its length', await seen(page, /Hockey game\s*(Today|Yesterday) · 1 h/), (await bodyText(page)).replace(/\s+/g, ' ').slice(0, 300))

  // Golf: a 9-hole round logged afterwards, switched from the sheet's 18-hole default
  await page.getByRole('button', { name: /Log a round/ }).click()
  await page.getByRole('radio', { name: '9 holes' }).click()
  const nineLength = await field(page, 'Length')
    .evaluate((input) => new Promise((resolve) => {
      const end = Date.now() + 4000
      const look = () => (input.value === '120' || Date.now() > end ? resolve(input.value) : setTimeout(look, 50))
      look()
    }))
  check('golf: 9 holes sets a 2-hour length', nineLength === '120', `Length shows ${nineLength}`)
  // How the round was played: a golf cart the first time (the lowest estimate), then the person's choice
  const cartFirst = (await page.getByRole('radio', { name: 'Golf cart' }).getAttribute('aria-checked')) === 'true'
  check('golf: asks how you played, a golf cart to start with', cartFirst && (await seen(page, /How you played/)))
  await page.getByRole('radio', { name: 'Carried bag' }).click()
  check('golf: Carried bag can be picked', (await page.getByRole('radio', { name: 'Carried bag' }).getAttribute('aria-checked')) === 'true')
  await page.getByRole('button', { name: 'Save round' }).click()
  await page.waitForURL(/train\/workout\//, { timeout: 10000 })
  check('golf: a round is saved and opens', await seen(page, /Golf Round \(9 Holes\)/), (await bodyText(page)).slice(0, 200))
  check('golf: the round says how it was played under its title', await seen(page, /(Today|Yesterday) · 2 h · Carried bag · [\d,]+ kcal/), (await bodyText(page)).slice(0, 200))
  await shot(page, 'golf-round')
  await go(page, '/train')
  check('golf: the round is listed with its length', await seen(page, /Golf, 9 holes\s*(Today|Yesterday) · 2 h/), (await bodyText(page)).replace(/\s+/g, ' ').slice(0, 300))
  check('golf: the row says when the last round was', await seen(page, /Last one (today|yesterday), 9 holes, 2 h/))
  await page.getByRole('button', { name: /Log a round/ }).click()
  check('golf: the next round starts as the last one was played', (await page.getByRole('radio', { name: 'Carried bag' }).getAttribute('aria-checked')) === 'true')
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await page.waitForTimeout(400)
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

  // Steps: the card on Today, and its sheet with the week, a typed count and the goal.
  const stepsCard = page.getByRole('button', { name: /^Steps/ })
  check('steps: Today shows the count against the goal', /[\d,]+\s*of 10,000/.test(await stepsCard.innerText()))
  await stepsCard.click()
  const steps = page.getByRole('dialog', { name: 'Steps' })
  await steps.getByText(/Counted by your band/).waitFor({ timeout: 10000 })
  check('steps: the sheet shows the week and its average', (await steps.getByRole('button', { name: /^Yesterday/ }).count()) === 1 && /Average before today: [\d,]+ a day/.test(await steps.innerText()))
  await checkFits(page, 'steps')
  await shot(page, 'steps')
  await steps.getByLabel("Type in today's steps").fill('12345')
  await steps.getByRole('button', { name: 'Save steps' }).click()
  check('steps: a typed count is shown instead of the band count', await seen(page, /12,345[\s\S]*You typed this in[\s\S]*Your band counted [\d,]+\./))
  await steps.getByRole('button', { name: 'Increase Daily goal' }).click()
  check('steps: the goal can be changed', await seen(page, /12,345[\s\S]*of 10,500/))
  await steps.getByRole('button', { name: /^Yesterday/ }).click()
  check('steps: a bar opens its day', await seen(page, /Type in steps for Yesterday/i))
  await steps.getByRole('button', { name: /^Today/ }).click()
  await steps.getByRole('button', { name: "Use the band's count" }).click()
  check("steps: the band's count comes back", await seen(page, /Counted by your band, up to/))
  await steps.getByRole('button', { name: 'Close' }).click()
  await steps.waitFor({ state: 'detached', timeout: 5000 })
  // Naps: the timer, a nap typed in, and removing it.
  await page.getByRole('button', { name: 'Start nap', exact: true }).click()
  check('nap: the timer runs and survives a reload', (await seen(page, /Tap when you wake up/)) && (await page.reload({ waitUntil: 'networkidle' }), await seen(page, /Tap when you wake up/)))
  await checkFits(page, 'nap: running')
  await shot(page, 'nap-running')
  await page.getByRole('button', { name: "I'm awake", exact: true }).click()
  check('nap: a tap by mistake saves nothing', (await seen(page, /under a minute/)) && (await seen(page, /Log nap/)))
  await page.getByRole('button', { name: 'Log nap', exact: true }).click()
  const napSheet = page.getByRole('dialog', { name: 'Log a nap' })
  // Yesterday, so the check does not depend on the time of day.
  const yesterday = await page.evaluate(() => { const d = new Date(); d.setDate(d.getDate() - 1); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-') })
  await napSheet.getByLabel('Day you woke up').fill(yesterday)
  await napSheet.getByLabel('Lay down').fill('03:00')
  await napSheet.getByLabel('Woke up', { exact: true }).fill('03:30')
  await napSheet.getByRole('button', { name: 'Save nap' }).click()
  check('nap: a nap inside the night is refused', await seen(page, /already have a sleep logged/))
  await napSheet.getByLabel('Lay down').fill('14:00')
  await napSheet.getByLabel('Woke up', { exact: true }).fill('14:40')
  await checkFits(page, 'nap: sheet')
  await shot(page, 'nap-sheet')
  await napSheet.getByRole('button', { name: 'Save nap' }).click()
  check('nap: a typed nap is saved', await seen(page, /Nap saved, /))
  await napSheet.waitFor({ state: 'detached', timeout: 5000 })
  await go(page, '/recover')
  await page.getByRole('button', { name: 'Previous day' }).click()
  await page.waitForTimeout(500)
  await shot(page, 'nap-recover')
  const napRow = page.getByRole('button', { name: /^Nap/ })
  const listed = await napRow.waitFor({ timeout: 5000 }).then(() => true, () => false)
  check('nap: Recover lists it', listed, (await bodyText(page)).replace(/\s+/g, ' ').slice(0, 300))
  if (listed) {
    await napRow.click()
    await page.getByRole('button', { name: 'Remove nap' }).click()
    check('nap: it can be removed', (await seen(page, /Nap removed/)) && (await napRow.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false)))
  }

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

/** Every model the app knows of, so one tap could ask more of them than it should. */
const MANY_MODELS = JSON.stringify({
  models: ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview'].map((id) => ({
    name: `models/${id}`,
    supportedGenerationMethods: ['generateContent', 'countTokens'],
  })),
})
const AI_HOSTS = /generativelanguage\.googleapis\.com|api\.groq\.com|openrouter\.ai/
/** How long the busy service takes to say it is busy, and the most a described meal may take to say it gave up. */
const BUSY_AFTER_MS = 8000
const DESCRIBE_LIMIT_SEC = 45 + 5

/**
 * A described meal. A quick answer opens the editor; when every model answers
 * "busy" after eight seconds, the wait names the model it is on, asks at most
 * four, and ends in plain words within the time limit, and Settings lists the
 * requests under Recent requests. Every request to an AI service is answered
 * by the test.
 */
async function describe(browser) {
  let phase = 'quick'
  const calls = []
  const routed = new Set()
  const { context, page, problems } = await fresh(browser, async (route) => {
    const request = route.request()
    routed.add(request)
    calls.push({ phase, url: request.url() })
    if (/\/v1beta\/models(\?|$)/.test(request.url())) return route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: MANY_MODELS })
    if (!/:generateContent/.test(request.url())) return refuseAi(route)
    if (phase === 'quick') return route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: geminiReply(PLATE) })
    await new Promise((resolve) => setTimeout(resolve, BUSY_AFTER_MS))
    const busy = { error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } }
    // The app may have stopped waiting by now; then there is nobody left to answer.
    return route.fulfill({ status: 503, headers: CORS, contentType: 'application/json', body: JSON.stringify(busy) }).catch(() => {})
  })
  const seenAi = []
  context.on('request', (request) => {
    if (AI_HOSTS.test(request.url()) && request.method() !== 'OPTIONS') seenAi.push(request)
  })

  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: 'Look around with sample data' }).click()
  await page.getByRole('heading', { name: 'Today' }).waitFor({ timeout: 30000 })
  await go(page, '/settings/ai')
  await page.getByRole('button', { name: 'Set up' }).first().click()
  const keyField = page.getByLabel('API key').first()
  await keyField.fill(TEST_KEY)
  await keyField.blur()
  check('describe: the key is saved on the device', await seen(page, /saved and has not been checked yet|Ready/i))

  const describeMeal = async (words) => {
    await go(page, '/today')
    await page.getByRole('button', { name: 'Log', exact: true }).click()
    await page.getByText('Describe a meal', { exact: true }).first().click()
    await field(page, 'What did you eat?').fill(words)
    await page.getByRole('button', { name: 'Estimate', exact: true }).click()
  }

  // (a) A quick answer opens the editor.
  await describeMeal('3 scrambled eggs on 2 slices of sourdough with butter')
  check('describe: a quick answer opens the editor', await seen(page, /Scrambled eggs[\s\S]*Sourdough toast[\s\S]*Butter/, 15000), (await bodyText(page)).slice(-200))
  await checkFits(page, 'describe: editor')
  await page.getByRole('button', { name: 'Save meal' }).click()
  await page.waitForTimeout(600)

  // (b) Every model is busy: Google answers 503 after eight seconds, every time.
  phase = 'busy'
  await describeMeal('a bowl of porridge with a banana and a spoon of honey')
  const started = Date.now()
  const statuses = new Set()
  let ended = 0
  let waitingShot = false
  while (Date.now() - started < 70_000) {
    const state = await page.evaluate(() => ({
      busy: (document.querySelector('.sheet .food-busy') || {}).innerText || '',
      banner: (document.querySelector('.sheet .banner') || {}).innerText || '',
    }))
    if (state.busy) statuses.add(state.busy.replace(/\s+/g, ' ').trim())
    if (state.banner) {
      ended = Date.now()
      break
    }
    if (!waitingShot && Date.now() - started > 10_500) {
      await shot(page, 'describe-waiting')
      await checkFits(page, 'describe: waiting')
      waitingShot = true
    }
    await page.waitForTimeout(250)
  }
  const tookSec = ended ? (ended - started) / 1000 : Infinity
  const said = [...statuses]
  check(`describe: busy models end in an error within ${DESCRIBE_LIMIT_SEC} s`, tookSec <= DESCRIBE_LIMIT_SEC, ended ? `${tookSec.toFixed(1)} s` : 'no error shown')
  check('describe: the error says the models are busy, in plain words', await seen(page, /busy right now[\s\S]*Try again in a minute/, 2000), (await bodyText(page)).slice(-300))
  const banner = page.locator('.sheet .banner')
  check('describe: the error offers Try again and Open Settings', (await banner.getByRole('button', { name: 'Try again' }).count()) === 1 && (await banner.getByRole('button', { name: 'Open Settings' }).count()) === 1)
  check('describe: while waiting, the status line named a model', said.some((line) => /gemini-[\w.-]+/.test(line)), said.join(' / '))
  check('describe: after five seconds the wait shows the time so far', said.some((line) => /\d+ seconds so far/.test(line)), said.join(' / '))
  const asked = calls.filter((call) => call.phase === 'busy' && /:generateContent/.test(call.url))
  check('describe: one tap asks at most four models', asked.length >= 1 && asked.length <= 4, `${asked.length}: ${asked.map((call) => (/models\/([^:]+):/.exec(call.url) || [])[1]).join(', ')}`)
  await checkFits(page, 'describe: error')
  await shot(page, 'describe-busy-error')

  // Settings, Photo estimates lists the requests just made.
  await banner.getByRole('button', { name: 'Open Settings' }).click()
  const leave = page.locator('.dialog').getByRole('button', { name: 'Open Settings' })
  if (await leave.count()) await leave.click()
  check('describe: Open Settings leads to Photo estimates', await seen(page, /Services are tried from the top down/), page.url())
  const listed = page.locator('.settings-log__item')
  await page.getByRole('heading', { name: 'Recent requests' }).scrollIntoViewIfNeeded()
  const rows = await listed.allInnerTexts()
  const busyRows = rows.filter((row) => /Busy/.test(row) && /gemini-/.test(row))
  const models = asked.map((call) => (/models\/([^:]+):/.exec(call.url) || [])[1])
  check(
    'describe: Recent requests lists each busy request with its model',
    busyRows.length === asked.length && models.every((model) => busyRows.some((row) => row.includes(model))),
    rows.map((row) => row.replace(/\s+/g, ' ')).join(' / '),
  )
  const offered = []
  for (const name of ['Copy log', 'Share log', 'Clear log']) if ((await page.getByRole('button', { name, exact: true }).count()) === 1) offered.push(name)
  check('describe: Recent requests offers Copy log, Share log and Clear log', offered.length === 3, offered.join(', '))
  await checkFits(page, 'describe: Recent requests')
  await shot(page, 'describe-recent-requests')

  // (c) Every request to an AI service was answered here; none went out.
  await page.waitForTimeout(300)
  const missed = seenAi.filter((request) => !routed.has(request))
  check('describe: every request to an AI service was answered by the test', seenAi.length > 0 && missed.length === 0, missed.map((request) => request.url()).join(' , ') || `${seenAi.length} requests`)
  check('describe: no errors in the console', problems.filter((p) => !/Failed to load resource|net::ERR/.test(p)).length === 0, problems.join(' || '))
  await context.close()
}

const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'

/** The band, played by the simulator built into the app, and what an iPhone without Bluetooth is told. */
async function band(browser) {
  // Also: two pages of Ember in one browser, with a stand-in for Bluetooth (one synthetic
  // heart-rate strap, defined below), where only one page may have the band.
  const { context, page, problems } = await fresh(browser)
  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: 'Look around with sample data' }).click()
  await page.getByRole('heading', { name: 'Today' }).waitFor({ timeout: 30000 })
  await go(page, '/recover/band')
  // The sample data comes with a sample band, which is never reconnected to: the screen offers the simulated band instead.
  check('band: the band screen offers a simulated band', await seen(page, /Try with a simulated band/))
  check('band: the sample band is not offered Reconnect', (await page.getByRole('button', { name: /^Reconnect/ }).count()) === 0)
  await checkFits(page, 'band: before connecting')
  await page.getByRole('button', { name: 'Try with a simulated band' }).click()
  check('band: the simulated band connects', (await seen(page, /Connected/, 30000)) && /Simulated band/.test(await bodyText(page)))
  check('band: live heart rate is shown', await seen(page, /HEART RATE, LIVE[\s\S]*\d+\s*bpm/i, 15000))
  await checkFits(page, 'band: connected')
  await shot(page, 'band-connected')
  // The trial download is under Advanced, with what it does in one line.
  await page.getByRole('button', { name: /^Advanced/ }).click()
  check('band: Advanced explains the trial download', await seen(page, /Trial download\s*Downloads one batch and leaves it on the band\. The band then needs about 15 s before the next download\./))
  check('band: Advanced has the detailed log switch', (await page.getByRole('switch', { name: 'Detailed log' }).count()) === 1)
  await page.getByRole('button', { name: 'Start a trial download' }).click()
  check('band: a trial download saves a batch and confirms nothing', await seen(page, /The trial download worked\.[\s\S]*Nothing was confirmed to the band/, 60000))
  await shot(page, 'band-trial')
  // Sync history at once: the band is still finishing the trial's transfer, so Ember waits and says so, then downloads.
  await page.getByRole('button', { name: /^Sync (history|again)$/ }).click()
  check('band: the download waits for the band and says so', await seen(page, /Waiting for the band to finish an earlier transfer, about \d+\s+s/, 10000))
  check('band: the wait offers Cancel', (await page.getByRole('button', { name: 'Cancel', exact: true }).count()) === 1)
  await checkFits(page, 'band: waiting for the band')
  await shot(page, 'band-waiting')
  check('band: a download shows progress', await seen(page, /Downloading/, 45000))
  check('band: the download finishes', await seen(page, /Downloaded (\d|less than a minute)[^.]*\.|Already up to date\./, 240000))
  check('band: the wait ended without an error', !/did not finish|did not start/.test(await bodyText(page)))
  await checkFits(page, 'band: synced')
  await shot(page, 'band-synced')
  // The band check, with what the download changed.
  check(
    'band: the band check shows each row in plain words',
    await seen(page, /Band check[\s\S]*Checked when Ember connected[\s\S]*Software[\s\S]*Battery[\s\S]*Clock[\s\S]*Answers Ember[\s\S]*Recording[\s\S]*Waiting to download[\s\S]*Live heart rate[\s\S]*Last download/),
  )
  check('band: the band check has the finished download', /Last download\s*Finished, (just now|\d+ min ago)/.test(await bodyText(page)))
  check('band: the band check does not keep a backlog the download fetched', /Waiting to download\s*Nothing, as of the last download/.test(await bodyText(page)))
  // The automatic-download switch: on by default, with what it does not do; it switches off and on.
  const autoSwitch = page.getByRole('switch', { name: 'Download new history automatically', exact: true })
  check('band: the automatic download switch is on, with its note', (await autoSwitch.getAttribute('aria-checked')) === 'true' && /When Ember connects, and every hour while the band stays connected and Ember is open in front\. It starts only after a download you started yourself has completed\./.test(await bodyText(page)))
  await autoSwitch.click()
  const switchedOff = (await autoSwitch.getAttribute('aria-checked')) === 'false'
  await autoSwitch.click()
  check('band: the automatic download switch turns off and on', switchedOff && (await autoSwitch.getAttribute('aria-checked')) === 'true')
  // The band's alarm: experimental, and how Every day works.
  check('band: the alarm says it is experimental', /Alarms on WHOOP 5\.0 are experimental: Ember can't promise it will vibrate or wake you, so keep a phone alarm\./.test(await bodyText(page)))
  check('band: Every day says how it works', /Ember sets the next alarm whenever it connects to the band, for example at the morning download\. The official WHOOP app may clear it if it connects\./.test(await bodyText(page)))
  // A wake time three hours ahead, as this browser's clock reads it, so the test buzz is never within 10 minutes of it.
  // The card writes times the way the browser does (12-hour with AM and PM in en-US), so the words come from the browser too.
  const wake = await page.evaluate(() => {
    const at = new Date(Date.now() + 3 * 3600_000)
    const words = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(at)
    return { field: `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`, words: words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
  })
  await field(page, 'Wake time').fill(wake.field)
  const acceptedLine = new RegExp(`The band accepted an alarm for ${wake.words} (today|tomorrow)\\.`)
  let accepted = false
  for (let attempt = 0; attempt < 4 && !accepted; attempt++) {
    await page.getByRole('button', { name: 'Set alarm', exact: true }).click()
    accepted = await seen(page, acceptedLine, 15000)
    // The band takes an alarm a few seconds after the last history it sent; until then Ember says to wait.
    if (!accepted) await page.waitForTimeout(3000)
  }
  check('band: Set alarm shows the accepted sentence', accepted, accepted ? '' : (await bodyText(page)).replace(/\s+/g, ' ').slice(0, 200))
  check('band: the read-back is shown', /Ember read it back, and the band reported the same time\./.test(await bodyText(page)))
  check('band: what was asked for is shown apart from the band', new RegExp(`You asked for\\s*${wake.words}, once`).test(await bodyText(page)))
  const alarmText = await bodyText(page)
  check(
    'band: the alarm says how to stop it, and that the official app may cancel it',
    /When it goes off, it keeps buzzing until you double-tap the band, for 2 minutes at most\./.test(alarmText) && /Opening the official WHOOP app may cancel this alarm\./.test(alarmText),
  )
  // The report the tap scrolled into view is clear of the sticky top bar.
  const reportClear = await page.evaluate(() => {
    const bar = document.querySelector('.topbar')?.getBoundingClientRect()
    const report = document.querySelector('.recover-alarm__status')?.getBoundingClientRect()
    return bar && report ? { ok: report.top >= bar.bottom - 1 && report.top < window.innerHeight, bar: Math.round(bar.bottom), report: Math.round(report.top) } : { ok: false }
  })
  check('band: the alarm report is not under the top bar', reportClear.ok, JSON.stringify(reportClear))
  // With nothing changed, Change reads Set again (one tap sends the same alarm again), and says when to use it.
  check('band: the alarm offers Set again and Turn off', (await page.getByRole('button', { name: 'Set again', exact: true }).count()) === 1 && (await page.getByRole('button', { name: 'Turn off', exact: true }).count()) === 1)
  check('band: the alarm says when to tap Set again', /Opening the official WHOOP app may cancel this alarm\. If you've opened it since, tap Set again\./.test(alarmText))
  // Every day while the alarm is on: it changes what was asked for at once, never showing another repeat,
  // and sends the band nothing (the diagnostics log under Advanced, open since the trial download, says so).
  const everyDay = page.getByRole('switch', { name: 'Every day', exact: true })
  await everyDay.click()
  check(
    'band: Every day changes the alarm that is on at once, sending nothing',
    (await everyDay.getAttribute('aria-checked')) === 'true' &&
      (await seen(page, new RegExp(`You asked for\\s*${wake.words}, every day`), 5000)) &&
      (await seen(page, /alarm: repeat changed by hand to daily \(nothing sent to the band\)/, 5000)),
  )
  await everyDay.click()
  check('band: Every day switches back to once', (await everyDay.getAttribute('aria-checked')) === 'false' && (await seen(page, new RegExp(`You asked for\\s*${wake.words}, once`), 5000)))
  // Set again: the same alarm once more, from the tap.
  const handSets = () => page.evaluate(() => (document.querySelector('pre.recover-log')?.textContent?.match(/alarm: set by hand for /g) ?? []).length)
  const setsBefore = await handSets()
  await page.getByRole('button', { name: 'Set again', exact: true }).click()
  const resent = await page
    .waitForFunction((n) => (document.querySelector('pre.recover-log')?.textContent?.match(/alarm: set by hand for /g) ?? []).length > n, setsBefore, { timeout: 20000 })
    .then(
      () => true,
      () => false,
    )
  check('band: Set again sends the same alarm again', setsBefore > 0 && resent && /Ember read it back, and the band reported the same time\./.test(await bodyText(page)), `log count before: ${setsBefore}`)
  check(
    'band: the alarm never promises more than the band said',
    !/will vibrate|will wake you|buzzes once|even if your phone is away|you were woken|\balarm set\b/i.test((await bodyText(page)).replace(/can't promise it will vibrate or wake you/g, '')),
  )
  await checkFits(page, 'band: alarm accepted')
  await shot(page, 'band-alarm')
  await page.getByRole('button', { name: 'Test buzz', exact: true }).click()
  check('band: Test buzz reports the buzz the band played', await seen(page, /The band played the test buzz\./, 20000))
  await page.getByRole('button', { name: 'Turn off', exact: true }).click()
  check('band: Turn off clears the alarm', await seen(page, /The band cleared its alarm\./, 20000))
  check('band: after Turn off the alarm can be set again', (await page.getByRole('button', { name: 'Set alarm', exact: true }).count()) === 1 && (await page.getByRole('button', { name: 'Turn off', exact: true }).count()) === 0)
  await checkFits(page, 'band: alarm off')
  // Copy log: the diagnostics log as plain text, and a toast. The clipboard is a stand-in.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.__copiedLog = text } } })
  })
  await page.getByRole('button', { name: 'Copy log' }).first().click()
  check('band: Copy log says the log was copied', await seen(page, /Log copied/, 5000))
  check('band: Copy log copies the log as text', /^Ember band diagnostics/.test(await page.evaluate(() => window.__copiedLog || '')))
  check('band: the log says what the band counted in steps', /steps: band count for \d{4}-\d\d-\d\d \S+/.test(await page.evaluate(() => window.__copiedLog || '')))
  // The alarm on the Today screen: with the band connected it is set right there.
  await go(page, '/today')
  const todayAlarm = await seen(page, /Band alarm[\s\S]*Wake time[\s\S]*When it goes off, it keeps buzzing until you double-tap the band/, 10000)
  check(
    'band: Today has the band alarm, set right there while connected',
    todayAlarm && (await page.getByRole('button', { name: 'Test buzz and more', exact: true }).count()) === 1 && (await page.getByRole('button', { name: 'Test buzz', exact: true }).count()) === 0,
    todayAlarm ? '' : (await bodyText(page)).replace(/\s+/g, ' ').slice(0, 240),
  )
  await field(page, 'Wake time').fill(wake.field)
  let setOnToday = false
  for (let attempt = 0; attempt < 4 && !setOnToday; attempt++) {
    await page.getByRole('button', { name: 'Set alarm', exact: true }).click()
    setOnToday = await seen(page, acceptedLine, 15000)
    if (!setOnToday) await page.waitForTimeout(3000)
  }
  check('band: Set alarm on Today shows the accepted sentence', setOnToday, setOnToday ? '' : (await bodyText(page)).replace(/\s+/g, ' ').slice(0, 240))
  await checkFits(page, 'band: alarm on Today')
  await shot(page, 'today-alarm')
  await page.getByRole('button', { name: 'Turn off', exact: true }).click()
  check('band: Turn off on Today clears the alarm', await seen(page, /The band cleared its alarm\./, 20000))
  await go(page, '/recover')
  // The day's figures load from the database, which may still be busy with the download's recalculation.
  const recovered = await seen(page, /^(?=[\s\S]*RECOVERY)(?=[\s\S]*STRAIN)(?=[\s\S]*SLEEP)/i, 15000)
  check('band: Recover shows recovery, strain and sleep', recovered, recovered ? '' : (await bodyText(page)).replace(/\s+/g, ' ').slice(0, 160))
  await checkFits(page, 'band: /recover')
  await shot(page, 'band-recover')
  // The night's estimated stages: last night's, or the night before when today's is not in yet.
  if (/No finished sleep yet/.test(await bodyText(page))) await page.getByRole('button', { name: 'See yesterday' }).click()
  const staged = await seen(page, /SLEEP STAGES\s*Estimated/i, 8000)
  check('band: Recover shows the night\'s estimated stages', staged && /Estimated/.test(await bodyText(page)) && /Deep[\s\S]*REM[\s\S]*Light[\s\S]*Awake/.test(await bodyText(page)), staged ? '' : (await bodyText(page)).replace(/\s+/g, ' ').replace(/^[\s\S]*?(The night before|Last night)/, '$1').slice(0, 300))
  await shot(page, 'band-recover-stages')
  // The alarm is found from Recover: its button in the top bar opens the band screen at the alarm card.
  await page.getByRole('button', { name: 'Band alarm' }).first().click()
  const alarmInView = await page
    .waitForFunction(() => {
      const h = [...document.querySelectorAll('h2')].find((el) => el.textContent.trim() === 'Band alarm')
      if (!h) return false
      const r = h.getBoundingClientRect()
      return r.top >= 0 && r.bottom <= window.innerHeight
    }, null, { timeout: 8000 })
    .then(() => true, () => false)
  check('band: the Band alarm button on Recover opens the band screen at the alarm', alarmInView && /show=alarm/.test(await page.evaluate(() => location.hash)))
  check('band: no errors in the console', problems.filter((p) => !/Failed to load resource|net::ERR/.test(p)).length === 0, problems.join(' || '))
  await context.close()

  // Two pages in one browser. navigator.bluetooth is a stand-in: a heart-rate strap with made-up
  // values, found again through getDevices(). Only one page may have the band; the other says so.
  function standInBluetooth() {
    const HR_SERVICE = '0000180d-0000-1000-8000-00805f9b34fb'
    const HR_MEASUREMENT = '00002a37-0000-1000-8000-00805f9b34fb'
    const notFound = () => new DOMException('No Services matching UUID found in Device.', 'NotFoundError')
    const device = new EventTarget()
    let connected = false
    let timer
    const measurement = new EventTarget()
    measurement.uuid = HR_MEASUREMENT
    measurement.value = null
    measurement.startNotifications = async () => {
      clearInterval(timer)
      timer = setInterval(() => {
        if (!connected) return
        measurement.value = new DataView(new Uint8Array([0, 60 + Math.floor(Math.random() * 4)]).buffer)
        measurement.dispatchEvent(new Event('characteristicvaluechanged'))
      }, 1000)
      return measurement
    }
    measurement.stopNotifications = async () => measurement
    const server = {
      device,
      get connected() {
        return connected
      },
      async getPrimaryService(uuid) {
        if (uuid !== HR_SERVICE) throw notFound()
        return { uuid, getCharacteristic: async (c) => { if (c === HR_MEASUREMENT) return measurement; throw notFound() } }
      },
    }
    Object.defineProperty(device, 'id', { value: 'stand-in-strap' })
    Object.defineProperty(device, 'name', { value: 'Test strap' })
    device.gatt = {
      device,
      get connected() {
        return connected
      },
      async connect() {
        connected = true
        return server
      },
      disconnect() {
        if (!connected) return
        connected = false
        clearInterval(timer)
        setTimeout(() => device.dispatchEvent(new Event('gattserverdisconnected')), 0)
      },
    }
    const bluetooth = new EventTarget()
    bluetooth.requestDevice = async () => device
    bluetooth.getDevices = async () => [device]
    bluetooth.getAvailability = async () => true
    Object.defineProperty(Navigator.prototype, 'bluetooth', { get: () => bluetooth, configurable: true })
  }
  const tabs = await fresh(browser)
  await tabs.context.addInitScript(standInBluetooth)
  const first = tabs.page
  await first.goto(BASE, { waitUntil: 'networkidle' })
  await first.getByRole('button', { name: 'Look around with sample data' }).click()
  await first.getByRole('heading', { name: 'Today' }).waitFor({ timeout: 30000 })
  await go(first, '/recover/band')
  await first.getByRole('button', { name: 'Connect', exact: true }).click()
  check('band: the first page connects to the stand-in strap', await seen(first, /Connected/, 20000))
  const second = await tabs.context.newPage()
  second.on('console', (m) => {
    if (m.type() === 'error') tabs.problems.push(`second page console: ${m.text().slice(0, 240)}`)
  })
  second.on('pageerror', (e) => tabs.problems.push(`second page: ${e.message.slice(0, 240)}`))
  await go(second, '/recover/band')
  const otherTab = /Another Ember tab has the band/
  // The second page may reconnect by itself and so take the band from the first, which was not
  // downloading; the first then takes it back with Use the band here.
  await Promise.race([seen(first, otherTab, 15000), seen(second, otherTab, 15000)])
  await second.waitForTimeout(1000)
  if (otherTab.test(await bodyText(first)) && !otherTab.test(await bodyText(second))) {
    await first.getByRole('button', { name: 'Use the band here' }).click()
    await seen(first, /Connected/, 20000)
  }
  check('band: the second page says another tab has the band', await seen(second, otherTab, 15000))
  check('band: the second page offers Use the band here', (await second.getByRole('button', { name: 'Use the band here' }).count()) === 1)
  check('band: the second page offers neither Connect nor Reconnect', (await second.getByRole('button', { name: /^(Connect|Reconnect)$/ }).count()) === 0)
  check('band: the first page has the band', /Connected/.test(await bodyText(first)) && !otherTab.test(await bodyText(first)))
  await checkFits(second, 'band: another tab has the band')
  await shot(second, 'band-other-tab')
  check('band: no errors in the console with two pages', tabs.problems.filter((p) => !/Failed to load resource|net::ERR/.test(p)).length === 0, tabs.problems.join(' || '))
  await tabs.context.close()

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
    if (standalone) {
      // As on a real iPhone, where the Home Screen app keeps its own data: no band has synced here.
      await phone.page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open('ember')
            open.onsuccess = () => {
              const tx = open.result.transaction(['dailyHealth', 'sleeps', 'hrMinutes', 'devices'], 'readwrite')
              for (const name of ['dailyHealth', 'sleeps', 'hrMinutes', 'devices']) tx.objectStore(name).clear()
              tx.oncomplete = () => resolve()
              tx.onerror = () => reject(tx.error)
            }
            open.onerror = () => reject(open.error)
          }),
      )
      await go(phone.page, '/recover')
      check(
        'band: Recover in the Home Screen app says the sleep and the alarm are in Safari',
        (await seen(phone.page, /Your sleep and band alarm are in Safari/)) && (await phone.page.getByRole('link', { name: 'Open Ember in Safari' }).getAttribute('href'))?.startsWith('x-safari-http'),
        (await bodyText(phone.page)).replace(/\s+/g, ' ').slice(0, 200),
      )
      await shot(phone.page, 'recover-iphone-home')
      await go(phone.page, '/today')
      const safariAlarm = await phone.page.getByRole('link', { name: 'Set the alarm in Safari' }).getAttribute('href', { timeout: 8000 }).catch(() => null)
      check(
        'band: Today in the Home Screen app opens the alarm in Safari',
        Boolean(safariAlarm?.startsWith('x-safari-http') && safariAlarm.endsWith('#/recover/band?show=alarm')) && (await seen(phone.page, /Open as Web App switched off/)),
        String(safariAlarm),
      )
      await checkFits(phone.page, 'band: Today in the Home Screen app')
      await shot(phone.page, 'today-iphone-home')
    }
    await phone.context.close()
  }
}

async function offline(browser) {
  const { context, page } = await fresh(browser)
  await page.goto(BASE, { waitUntil: 'networkidle' })
  const registered = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return false
    // Ready means every file is stored: against the live site that is a download, not a local copy.
    const registration = await Promise.race([navigator.serviceWorker.ready, new Promise((resolve) => setTimeout(() => resolve(null), 90000))])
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
  const parts = { setup, sample, meal, describe, band, offline }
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
