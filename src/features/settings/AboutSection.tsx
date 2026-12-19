import { Section } from '@/ui'
import { SectionPage } from './parts'

/** The build's version (date and commit), or "dev" when running from source. */
export const APP_VERSION: string = import.meta.env.VITE_APP_VERSION || 'dev'

const CREDITS: readonly { name: string; note: string }[] = [
  { name: 'free-exercise-db', note: 'The exercise list, instructions and pictures. Public domain (Unlicense).' },
  { name: 'USDA FoodData Central', note: 'Nutrient values for common foods, from the U.S. Department of Agriculture.' },
  { name: 'Open Food Facts', note: 'Packaged foods by barcode, looked up live when you scan. Open Database License (ODbL).' },
  { name: 'The open-source band-protocol research community', note: 'Their published work on how fitness bands talk over Bluetooth makes reading your own band possible.' },
  { name: 'Archivo', note: 'The typeface. SIL Open Font License.' },
  { name: 'Lucide', note: 'The icons. ISC License.' },
]

/** Settings, About: what the app is, where data goes, and credits. */
export function AboutSection() {
  return (
    <SectionPage title="About">
      <Section title="Ember">
        <div className="settings-prose">
          <p>Ember is a personal fitness log: photograph meals to track calories, log workouts, follow your weight toward a goal, and read your own heart-rate band.</p>
          <p className="t-muted">It runs entirely on this device and works without a connection. There is no account and no server.</p>
        </div>
      </Section>

      <Section title="Your data">
        <div className="settings-prose">
          <p>Everything you log stays on this device and goes nowhere, with one exception.</p>
          <p className="t-muted">
            When you ask for an estimate, the photo or the text you entered is sent to the AI provider you chose, at that moment and for that request only.
          </p>
          <p className="t-muted">
            Two look-ups fetch public data and carry nothing you have logged: scanning a barcode or searching packaged foods sends the barcode or the search words to Open Food Facts, and exercise pictures are downloaded from GitHub the first time they are shown.
          </p>
          <p className="t-muted">A backup goes only where you put the file.</p>
        </div>
      </Section>

      <Section title="Not a medical device">
        <div className="settings-prose t-muted">
          <p>
            Calorie targets, estimates from photos, and readings such as heart rate, sleep and recovery are estimates for general fitness. They are not medical advice and are not meant to diagnose, treat or monitor any condition. Talk to a clinician before a large change in how you eat or train, and about any reading that worries you.
          </p>
        </div>
      </Section>

      <Section title="Credits">
        <ul className="settings-credits">
          {CREDITS.map(({ name, note }) => (
            <li key={name}>
              <span className="settings-credits__name">{name}</span>
              <span className="settings-credits__note">{note}</span>
            </li>
          ))}
        </ul>
      </Section>

      <p className="settings-version t-small t-faint t-num">Version {APP_VERSION}</p>
    </SectionPage>
  )
}
