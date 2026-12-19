import { useLiveQuery } from 'dexie-react-hooks'
import { navigate } from '@/app/router'
import { DAY_MS } from '@/lib/dates'
import { db } from '@/lib/db'
import { BACKUP_REMIND_KEY, setKv, useKv, useSettings } from '@/lib/settings'
import { Banner, Button } from '@/ui'

/** A backup older than this is worth a reminder. */
const STALE_DAYS = 7
/** "Later" means this long. */
const SNOOZE_DAYS = 3
/** Enough logged that losing it would hurt. */
const WORTH_KEEPING = 6

/**
 * Everything lives in this browser's storage, which a phone can clear: a browser
 * that is not opened for a while, a reset, a lost phone. The only copy that
 * survives is a backup file, so the app asks for one once a week.
 */
export function BackupNudge() {
  const settings = useSettings()
  const remindAfter = useKv<number>(BACKUP_REMIND_KEY, 0)
  const entries = useLiveQuery(async () => (await db.meals.count()) + (await db.workouts.count()) + (await db.weights.count()), [])
  if (!settings || remindAfter === undefined || entries === undefined) return null

  const now = Date.now()
  const last = settings.lastBackupAt
  const days = last > 0 ? Math.floor((now - last) / DAY_MS) : null
  if (entries < WORTH_KEEPING || now < remindAfter || (days !== null && days < STALE_DAYS)) return null

  return (
    <Banner
      title={days === null ? 'No backup yet' : `Last backup was ${days} days ago`}
      actions={
        <>
          <Button size="sm" onClick={() => navigate('/settings/data')}>
            Back up now
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void setKv(BACKUP_REMIND_KEY, Date.now() + SNOOZE_DAYS * DAY_MS)}>
            Later
          </Button>
        </>
      }
    >
      Everything you log is kept only in this browser on this phone. A backup file is the one copy that survives if the phone is lost or the browser&rsquo;s data is cleared.
    </Banner>
  )
}
