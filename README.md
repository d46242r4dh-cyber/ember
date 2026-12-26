# Ember

A personal fitness log that runs on your phone: photograph meals to track calories, log
workouts, follow your weight toward a goal, and read your own heart-rate band.

**Open it:** https://d46242r4dh-cyber.github.io/ember/

Ember is a web app with no account and no server. Everything you log is stored on the device
you log it on, and it keeps working without a connection.

## What it does

| | |
|---|---|
| **Food** | Photograph a meal and get an estimate of what is on the plate, with calories and macros for each item. Correct anything by hand or in a sentence ("the rice was about half that") before saving. Also: describe a meal in words, scan a barcode, photograph a nutrition label, search 1,900 built-in foods and packaged products, reuse saved meals, track water. |
| **Train** | Start a workout, photograph a machine to find the exercise (or search 900 of them), then type sets, reps and weight. Rest timer, personal records, estimated one-rep max, a suggestion for the next set, plate loading. Log an ice hockey game or practice, or a round of golf (9 or 18 holes, carrying the bag, with a push cart or in a golf cart), afterwards in a few taps; the band's heart rate is added once it syncs. |
| **Progress** | Weigh-ins, a smoothed trend, pace against your goal, a projected date, and a calorie target that follows what your own data says you burn. Short coaching notes on Today. |
| **Steps** | Today's steps against a goal, with the last seven days. A WHOOP 5.0 band counts them; a count from your phone can be typed in for any of those days instead. |
| **Recover** | Sleep with estimated stages (deep, REM, light), recovery, strain and heart rate from a band you already own, read over Bluetooth, and the band's own alarm on a WHOOP 5.0. Experimental: see [The band](#the-band). |
| **Your data** | One backup file holds everything, photos included. Import it on another phone or browser. |

## Put it on an iPhone

1. Open the address above in **Safari** and go through setup. It asks for your height, weight,
   activity and goal, and turns them into daily targets you can change later.
2. Add it to the Home Screen from Safari's Share menu, **Add to Home Screen**. There are two
   ways to do that, and they differ in one thing that matters:

| | Opens | Bluetooth band | Data |
|---|---|---|---|
| **"Open as Web App" off** | in Safari, as a tab | works, with the extension below | Safari's own storage |
| **"Open as Web App" on** | full screen, like an app | does not work: iOS loads no Safari extensions there | separate storage, kept apart from Safari |

If you want the band, use the first. If you never will, the second looks nicer. The two do not
share data: to move from one to the other, export a backup in one and import it in the other
(Settings, Data and backup).

On a computer or an Android phone, open the same address in Chrome or Edge.

## Photo estimates need a free key

The estimate from a photo is made by an AI service that you connect with your own key. Ember
never sees the key or the photo on any server, because it has none: the phone talks to the
service directly.

1. Open [aistudio.google.com/apikey](https://aistudio.google.com/apikey), sign in with a Google
   account and choose **Create API key**. No card is needed for the free tier.
2. Copy the key and paste it into Ember: the "Photo estimates" step of setup, or later under
   Settings, Photo estimates, Google Gemini. **Check key** tells you whether it works.

The free tier allows a limited number of requests a day (at the time of writing, roughly twenty
photo estimates on the best free model, more on the smaller ones). Ember uses the best model
your key allows and steps down when one runs out. A second service (Groq or OpenRouter, both
with free keys) can be added as a fallback on the same settings page. Search, barcodes, saved
meals and typing a meal in by hand work with no key at all.

What leaves the phone for an estimate: the photo, shrunk first, the note you typed with it, and
the instructions that ask for a structured answer. Nothing else you have logged is sent. On the
free tiers the provider may use what it receives to improve its models; read its terms if that
matters to you.

An estimate from a picture is an estimate. Oil, butter and portion size are what it gets wrong
most, which is why every item can be corrected before it is saved.

## The band

Ember can read a WHOOP 4.0, 5.0 or MG band directly over Bluetooth, without the official app or
a membership: live heart rate, and the history the band stores while you wear it, from which
Ember works out sleep, recovery and strain with its own formulas.

**This part is experimental.** It was written from other people's published research into how
the band talks. It has since downloaded history from one WHOOP 5.0 band through Safari on an
iPhone; other models and firmware have only been run against a simulated band. Known unknowns:

- Newer WHOOP 5.0 firmware may refuse to hand over history or live heart rate unless the
  official app has recently unlocked it. Whether a band with a lapsed membership does is not
  known.
- The band wants an encrypted (paired) Bluetooth link for most of what it sends. A phone that
  was paired with the band through the official app has the best chance. Chrome on Windows is
  reported not to pair with it.
- If the full connection fails, Ember falls back to the standard heart-rate broadcast, which
  gives live heart rate only.

Two rules are built in, because the band is yours and its memory is not a place for
experiments. Ember only ever sends commands from a short list: reading, setting the band's clock
when it is wrong, and, on a WHOOP 5.0 and only when you ask, the alarm and a test buzz. Nothing
updates firmware, resets, erases or changes how the band records. And when history is
downloaded, the band forgets each batch once it is acknowledged, so Ember saves the raw data on
the phone first and acknowledges second. A **trial download** (under Advanced on the band
screen) downloads one batch, saves it and acknowledges nothing, so the band still holds all of
it. The band then needs about 15 seconds before the next download.

### Using the band screen

- **Open Ember in one Safari tab.** Only one Ember tab can use the band at a time. When another
  tab has it, the band screen says **Another Ember tab has the band**: switch to that tab, or tap
  **Use the band here** to move the band to this one. If that tab is downloading, taking over
  stops its download; everything it received so far is kept, and the band keeps the rest for the
  next sync. This tab then waits about 15 seconds, until the band has left that transfer, before
  it greets the band.
- **Waiting for the band to finish an earlier transfer, about 12 s**: after a trial download or
  a stopped download the band keeps that transfer open a little longer and ignores a new request
  until it ends. Ember counts down and then asks; **Cancel** stops waiting. If the band answers
  but never starts sending, Ember asks again, up to three times, and then says so. The same wait
  can show while Ember connects, when another tab or the last connection left the band in a
  transfer; if the band is still busy after 30 seconds, Ember stops and asks you to tap
  **Reconnect** a minute later.
- **Ember reconnects by itself** where the browser allows it: when the band screen opens, when
  Safari shows the page again, and once after the link drops. Meanwhile the screen says
  **Reconnecting to your band**. After a reload this needs a browser or extension that can list
  the bands it allowed, and some only connect after a tap. Where it cannot, and after
  **Disconnect**, the screen says why and whether to tap **Reconnect** or **Connect**.

### The band's alarm (WHOOP 5.0)

**This is experimental.** On a WHOOP 5.0, **Band alarm** asks the band to store an alarm.
Ember can't promise it will vibrate or wake you, so keep a phone alarm. It is on **Today**, right
under the dials: with the band connected you set it there; otherwise the card shows the alarm and
**Set the alarm** opens the band screen, where you connect, at the alarm. The alarm clock at the
top of Recover and **Band alarm** under last night's sleep open the same place. The Home Screen
app can't reach the band, so there the card opens Ember in Safari at the alarm. If you add Ember
to the Home Screen from Safari with **Open as Web App** switched off, its icon opens Ember in
Safari, alarm and all.

- Choose the **Wake time** and tap **Set alarm**. The card keeps what the band reported apart
  from what you asked for: "The band accepted an alarm for 6:30 AM tomorrow", and whether the
  band reported the same time when Ember read it back. Times are written the way your phone
  writes them. Only the band's own report that the alarm ran, which usually arrives with the next
  download, makes it say "The band reported that its alarm ran at 6:30 AM".
- Ember sets the alarm only when it found the band's clock right on this connection (it sets
  the clock when it is off). If the band would not take the time, the card says so and sets
  nothing: keep a phone alarm.
- **Every day**: the band stores an alarm as one date and time, so Ember sets the next one
  whenever it connects to the band, for example at the morning download. If the band stays
  connected past the alarm time (the phone left locked overnight with Ember open), Ember sets the
  next one about 10 minutes after the alarm time, or once Ember is back in front, after any
  download. On a day Ember does not connect to the band, no next alarm is set. While an alarm is
  on, the switch changes it at once ("You asked for" shows the change) and sends the band
  nothing: the band already holds the next alarm.
- With the same time, **Change** reads **Set again**: one tap sends the same alarm to the band
  again, for example after the official WHOOP app may have cleared it. Ember never sends it again
  by itself for that.
- When it goes off, it keeps buzzing until you **double-tap the band**, for 2 minutes at most:
  the longest the band takes. (WHOOP's own app sets 30 seconds. The 2 minutes rest on other
  people's documentation; if the band refuses them, Ember sets the 30-second alarm instead and
  says so.) **Turn off** asks the band to clear the alarm, and the card says whether the band
  confirmed it; it does not stop a vibration that is already running.
- The official WHOOP app may clear the alarm if it connects to the band.
- **Test buzz** (on the band screen) plays the alarm's buzz once, so you know what it feels like. Ember holds it
  back below 20 % battery, within 10 minutes of the alarm time, and when it did not find the
  band's clock right on this connection (those 10 minutes are measured on your phone's clock).
- The alarm can be set only while the band is connected in this tab and no download is running;
  the card says so. Where a new connection is needed while the band is still connected, it says to
  open **Advanced**, tap **Disconnect** and connect again. A WHOOP 4.0 has no alarm that Ember can
  use.

### Automatic download and the band check

**Download new history automatically** (on the band screen, on unless you switch it off)
starts a download by itself when Ember connects to a WHOOP band, so opening Ember in the morning
fetches the night, and again every hour while the band stays connected and Ember stays open in
front. It starts only after a download you started yourself has completed on that band, not
within 15 minutes of the last one, and not for an hour after one ran into trouble. Keep Ember in
front: it waits while the page is in the background. If the band stayed connected while Ember was
in the background for 15 minutes or more (overnight, for example), or the hour came while it was,
it downloads once Ember is in front again. Under the switch, the screen says why it did not start,
and once your first download has finished, that it downloads by itself from the next connection.

Nothing downloads while Ember is closed, in the background or the phone is locked: on an iPhone
a web page gets no Bluetooth then, so the hourly download needs Ember open on the screen. Opening Ember at any time also downloads what is new, so opening it a few times a day
keeps the history current.

**Band check** shows what Ember learned when it connected, from what it asks the band anyway:
the software version, battery, whether the clock was right, whether the band answers Ember,
whether it has been recording, about how much history waits to be downloaded (an estimate),
whether live heart rate arrives, and how the last download ended. Anything wrong gets one line on
what it means. The same check is at the top of the diagnostics log.

### On an iPhone

Safari has no Bluetooth of its own. The free [beacio](https://apps.apple.com/app/id6761301368)
Safari extension adds it (iOS 18 or later).

1. Install beacio from the App Store.
2. Settings, Apps, Safari, Extensions, beacio: turn on **Allow Extension**, and under
   Permissions set **Other Websites** to **Allow**.
3. Open Ember in a normal Safari tab (not from a full-screen Home Screen icon, not in Private
   Browsing) and reload the page.
4. In Ember: Recover, then the band screen, then **Connect**. If it says Bluetooth is not
   switched on for this site, open the page menu in Safari's address bar, choose beacio, then
   **Enable Web Bluetooth**, and connect again.

The band screen shows these steps itself whenever it finds Safari without the extension, and
offers **Open in Safari** when Ember was opened from a full-screen Home Screen icon.

Quit the official WHOOP app first; while it is connected to the band, nothing else can be.
Keep Ember on screen during a download: iOS pauses a web page in the background, and a long
backlog takes many minutes. If beacio does not work on your phone, the free Bluefy browser is
the alternative; it has Bluetooth built in and keeps its own separate data.

### If it does not connect

The band screen keeps a diagnostics log of everything said between the phone and the band. When
something fails, and always under Advanced, **Share diagnostic log** opens the share sheet and
**Copy log** copies the log as plain text to paste into a message. It contains the band's
Bluetooth name, which includes its serial number, and the bytes the phone and the band exchanged,
with the serial number and key in the band's first reply left out. History appears only as counts
and times, without heart-rate readings, unless **Detailed log** (Advanced) is on: it adds the
first history records of each connection with their readings. After a download it also says what
the band's step count came to that day and the day before, and once, after the update that
brought steps, for the days already stored.

## Your data

- Stored in the browser's own database (IndexedDB) on the device. No account, no cloud, no
  analytics.
- **Back up.** Settings, Data and backup, Export a backup writes one file with everything,
  photos included. Keep it somewhere other than the phone. Today reminds you once a week.
- **Restore or move.** Import a backup shows what is in the file first, then either merges it
  with what is on the device or replaces it.
- Never in a backup: API keys, cached look-ups, the band's diagnostics log and its raw frames.
- A browser can clear a site's storage, for example when the site has not been opened for a
  long time. The backup file is the copy that survives.
- Erase everything is on the same settings page.

## About the numbers

- **Targets.** Resting energy from the Mifflin-St Jeor equation, times an activity factor, with
  a deficit or surplus for the pace you choose (7,700 kcal per kg). The pace is capped and the
  target never goes below a floor. After a few weeks of weigh-ins and logged food, Ember
  measures what you actually burn from your own data and adjusts in small steps.
- **Trend.** The weight shown is a smoothed trend, because a single weigh-in moves with water
  and meals.
- **Pace.** How fast your weight is changing is measured from the weigh-ins together with its
  own margin of error, so it does not lag behind the scale. The margin widens when weigh-ins
  swing together for days, as with water held over a monthly cycle. The status (on track,
  ahead, behind) and the date at your pace appear only once that margin is small, usually
  after three to five weeks of regular weigh-ins, and again for a while after a break from the
  scale. Until then Progress counts down the weigh-ins it still needs, once it knows how often
  you weigh in, and gives the date your plan would reach. The "too fast" warning can come
  sooner, but only for a loss well over 1% of your weight a week, and Progress then shows that
  rough pace too. Neither the status nor the warning shows while your last weigh-in is more
  than a week old.
- **Full days of logging.** Averages of what you eat count a day once it reaches about 60% of
  your resting energy, or once breakfast, lunch and dinner each hold at least a tenth of it.
  The coaching notes, the Eating averages on Progress and the measured burn all count the same
  days. So someone who eats very little across three meals still gets the note about eating
  too little, while a small snack the app happened to file as dinner does not make a
  half-logged day count. Something logged as it is eaten between 15:00 and 17:00, which the app
  files under snacks, counts as lunch; something typed in later does not.
- **Sleep, recovery and strain** are Ember's own calculations from heart rate, heart-rate
  variability and movement. They are in the spirit of what fitness bands show, they are not the
  same formulas, and the numbers will differ from any official app.
- **Sleep stages** (deep, REM, light, awake) are an experimental estimate. Each minute asleep is
  scored from signs sleep research associates with each stage, measured against the same night:
  deep sleep has the steadiest, lowest heart rate and the highest beat-to-beat variability and
  comes mostly early in the night; REM has a slightly higher, irregular heart rate and lower
  variability, starts about an hour after you fall asleep and grows towards the morning. A
  Viterbi pass then picks the likeliest sequence given how long stages usually last. Awake
  minutes are the sleep detector's own. The method has only been checked on made-up nights, and
  no wrist band reads stages the way a sleep lab does, so stages feed no score; look at the
  pattern over several nights. The approach follows the stager described by the
  [whoop-rs](https://github.com/tanarchytan/whoop-rs) project; its fitted weights are not used.
- **Steps** come from a running count in the records a WHOOP 5.0 band already stores each second;
  Ember adds up how much it rises from midnight to midnight, while the band is on the wrist. They
  arrive with each download, so today's count is as old as the last one. Other projects read the
  field the same way, but this project knows of no check of it against counted steps, and one
  such check on a WHOOP 4.0's similar count found it 5 to 41% high. Compare a walk with your phone's count, and
  type in the phone's number where the band's is off. Steps do not change the calorie target.
- **Naps.** Start and end one with a tap on Today, or type the times. The band does not know what
  you are doing; Ember marks the span and measures how much of it you slept from movement and heart
  rate once the band has synced. It also asks about still stretches of 20 minutes to 6 hours that
  look like a nap. A nap lowers the sleep you need the next night and does not change last night's.
- **Workout energy.** A gym session uses the MET values for resistance training; an ice hockey
  game uses 10.0 MET and a practice 8.0 MET; a round of golf 4.3 MET carrying the bag, 4.5 with a
  push cart and 3.5 in a golf cart (4.5, "golf, general", for a round that doesn't say), from the
  [2024 Adult Compendium of Physical Activities](https://pacompendium.com/sports/). When the band
  recorded the session, the result is averaged with an estimate from your heart rate (the Keytel
  equation).

Ember is not a medical device and gives no medical advice.

## Development

```bash
npm ci
npm run dev          # development server
npm test             # unit tests (Vitest)
npm run build        # type-check and production build into dist/
```

Looking at the built app the way GitHub Pages serves it, and walking through it at phone size
(setup, a weigh-in, a workout, a meal photo with a canned AI answer, backup, offline start):

```bash
node scripts/serve-dist.cjs &
node scripts/e2e-smoke.cjs --base http://127.0.0.1:4173/ember/
```

`node scripts/sheet.cjs` renders many screens into one contact sheet; its header lists the
options. In a development build, `#/dev/seed` loads six weeks of sample data.

Pushing to `main` runs the tests, builds, and publishes to GitHub Pages
(`.github/workflows/deploy.yml`).

| Path | What is there |
|---|---|
| `src/features/*` | The screens: today, food, train, progress, recover, onboarding, settings |
| `src/ai` | Requests to the AI services and the checks on their answers |
| `src/band` | Bluetooth transport, the band's protocol, the sync client, a simulated band. `PROTOCOL.md` records what is known, with the evidence for each statement |
| `src/lib/health` | Sleep, recovery and strain from heart-rate minutes |
| `src/lib/nutrition` | Targets, weight trend, measured energy use, coaching notes |
| `src/lib/food`, `src/lib/training` | Food search and portions, barcodes; the exercise list and strength maths |
| `src/ui` | The interface kit and charts |
| `public/data` | The built-in food table and exercise list, built by `scripts/build-*.mjs` |

Stack: Vite, React, TypeScript, Dexie (IndexedDB), a Workbox service worker.

## Credits

- Food values: [USDA FoodData Central](https://fdc.nal.usda.gov/), SR Legacy. Public domain.
- Packaged foods: [Open Food Facts](https://world.openfoodfacts.org/), Open Database License.
- Exercises, instructions and pictures: [free-exercise-db](https://github.com/yuhonas/free-exercise-db).
- The open-source research into how fitness bands talk over Bluetooth. The projects are listed,
  with their licences, in section 9 of `src/band/PROTOCOL.md`. The code here is an independent
  implementation written from those descriptions.
- Typeface: Archivo (SIL Open Font License). Icons: Lucide (ISC). Barcode reading: zxing-wasm
  and barcode-detector (MIT).

WHOOP is a trademark of WHOOP, Inc. Ember is a personal project and is not affiliated with,
endorsed by or supported by WHOOP, Google, or any other company named here.
