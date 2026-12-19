import { useEffect, useRef, useState } from 'react'
import { Download, FlaskConical, Share, ShieldCheck, Trash2, Upload } from 'lucide-react'
import { Choices } from '@/features/onboarding/parts'
import { navigate } from '@/app/router'
import { backupFileName, BackupError, describeBackup, exportBackup, importBackup, type BackupSummary, type BackupTable, type ImportMode } from '@/lib/backup'
import { formatDayLong, formatMonthDay, formatTime, toISODate } from '@/lib/dates'
import { requestPersistentStorage, storageEstimate } from '@/lib/db'
import { clearAllData, hasOwnData, OwnDataError, seedDemoData } from '@/lib/demo'
import { getSettings, updateSettings, useSettings } from '@/lib/settings'
import { formatNumber } from '@/lib/units'
import { Banner, Button, ListRow, Row, Rows, Section, Sheet, Skeleton, TextField, useConfirm, useToast } from '@/ui'
import { forgetAllChanges } from './kept'
import { formatBytes, SectionPage } from './parts'

/** What a backup's tables are called when their counts are listed; kv (settings) is described in words instead. */
const TABLE_LABEL: readonly [BackupTable, string][] = [
  ['meals', 'Meals'],
  ['savedFoods', 'Saved meals'],
  ['water', 'Water entries'],
  ['workouts', 'Workouts'],
  ['exercises', 'Custom exercises'],
  ['weights', 'Weigh-ins'],
  ['photos', 'Photos'],
  ['sleeps', 'Sleeps'],
  ['dailyHealth', 'Days of health data'],
  ['hrMinutes', 'Minutes of heart rate'],
  ['devices', 'Bands'],
]

const MODE_OPTIONS: readonly { value: ImportMode; title: string; description: string }[] = [
  { value: 'merge', title: 'Merge', description: 'Adds what this device does not have. Where both have the same record, the newer one is kept.' },
  { value: 'replace', title: 'Replace', description: 'Erases what is on this device first, then loads the backup.' },
]

interface PickedFile {
  file: Blob
  name: string
  summary: BackupSummary
}

function problemText(error: unknown): string {
  return error instanceof BackupError ? error.message : 'Something unexpected went wrong. Nothing was changed. Try again.'
}

/** Whether the browser can hand this file to the share sheet (iOS and Android can; most desktop browsers cannot). */
function canShareFile(file: File): boolean {
  try {
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })
  } catch {
    return false
  }
}

function download(file: File): void {
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = file.name
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

function SummaryRows({ summary }: { summary: BackupSummary }) {
  const rows = TABLE_LABEL.filter(([table]) => summary.counts[table] > 0)
  return (
    <Rows>
      <Row label="Profile" value={summary.hasProfile ? (summary.profileName ?? 'Included') : 'None'} />
      {rows.map(([table, label]) => (
        <Row key={table} label={label} value={formatNumber(summary.counts[table])} />
      ))}
      {summary.firstDay && summary.lastDay ? (
        <Row label="Days covered" value={summary.firstDay === summary.lastDay ? formatMonthDay(summary.firstDay) : `${formatMonthDay(summary.firstDay)} to ${formatMonthDay(summary.lastDay)}`} />
      ) : null}
    </Rows>
  )
}

/** Settings, Data and backup: export, import, storage, sample data and erasing everything. */
export function DataSection() {
  const settings = useSettings()
  const toast = useToast()
  const confirm = useConfirm()
  const fileInput = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  const [busy, setBusy] = useState<'export' | 'read' | 'import' | 'sample' | 'erase' | 'persist' | null>(null)
  const [exported, setExported] = useState<{ file: File; summary: BackupSummary } | null>(null)
  const [picked, setPicked] = useState<PickedFile | null>(null)
  const [mode, setMode] = useState<ImportMode | null>(null)
  const [problem, setProblem] = useState<{ title: string; text: string } | null>(null)
  const [storage, setStorage] = useState<{ usedBytes: number; quotaBytes: number } | null | undefined>(undefined)
  const [persisted, setPersisted] = useState<boolean | undefined>(undefined)
  const [erasing, setErasing] = useState(false)
  const [eraseWord, setEraseWord] = useState('')

  const refreshStorage = async () => {
    const [estimate, kept] = await Promise.all([
      storageEstimate(),
      (async () => {
        try {
          return (await navigator.storage?.persisted?.()) ?? false
        } catch {
          return false
        }
      })(),
    ])
    if (!alive.current) return
    setStorage(estimate)
    setPersisted(kept)
  }

  useEffect(() => {
    alive.current = true
    void refreshStorage()
    return () => {
      alive.current = false
    }
  }, [])

  // ---------------------------------------------------------------- export

  const prepareExport = async () => {
    setBusy('export')
    setProblem(null)
    try {
      const at = Date.now()
      const blob = await exportBackup(at)
      const file = new File([blob], backupFileName(at), { type: 'application/json' })
      // Reading the file back proves it can be imported before it is handed over.
      const summary = await describeBackup(file)
      if (alive.current) setExported({ file, summary })
    } catch {
      if (alive.current) setProblem({ title: 'The backup could not be made', text: 'There may not be enough free memory for all the photos. Close other apps and try again.' })
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  const finishExport = async () => {
    await updateSettings({ lastBackupAt: Date.now() })
    if (!alive.current) return
    setExported(null)
    toast('Backup exported')
  }

  /** Called straight from the tap, with the file already made: iOS only opens the share sheet during a tap. */
  const share = async (file: File) => {
    try {
      await navigator.share({ files: [file], title: 'Ember backup' })
      await finishExport()
    } catch (error) {
      // Closing the share sheet is not a failure; anything else falls back to a download.
      if (error instanceof DOMException && error.name === 'AbortError') return
      download(file)
      await finishExport()
    }
  }

  const save = async (file: File) => {
    download(file)
    await finishExport()
  }

  // ---------------------------------------------------------------- import

  const readPicked = async (file: File | undefined) => {
    if (!file) return
    setBusy('read')
    setProblem(null)
    try {
      const summary = await describeBackup(file)
      if (!alive.current) return
      setMode(null)
      setPicked({ file, name: file.name, summary })
    } catch (error) {
      if (alive.current) setProblem({ title: 'This file cannot be imported', text: problemText(error) })
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  /** Put the data back as it was before an import or a sample-data load. */
  const undoWith = (snapshot: Blob, lastBackupAt: number) => async () => {
    try {
      await importBackup(snapshot, 'replace')
      // Changes left unsaved in other sections belonged to the data that was just replaced.
      forgetAllChanges()
      await updateSettings({ lastBackupAt })
      toast('Undone. Your data is as it was.')
    } catch {
      toast('The change could not be undone.', { kind: 'error' })
    }
  }

  const runImport = async () => {
    if (!picked || !mode) return
    if (mode === 'replace') {
      const sure = await confirm({
        title: 'Replace everything on this device?',
        body: 'All meals, workouts, weigh-ins, photos and band data stored here are erased and the backup is loaded in their place. API keys stay.',
        confirmLabel: 'Replace everything',
        danger: true,
      })
      if (!sure) return
    }
    setBusy('import')
    try {
      const before = await getSettings()
      const snapshot = await exportBackup()
      const result = await importBackup(picked.file, mode)
      // Changes left unsaved in Goal and plan or Profile were made to the profile that is now replaced.
      const profile = result.tables.profile
      if (mode === 'replace' || (profile && profile.added + profile.updated > 0)) forgetAllChanges()
      // After a replace the data here is the backup's data, so the backup is the latest copy of it.
      if (mode === 'replace' && picked.summary.exportedAt > 0 && picked.summary.exportedAt <= Date.now()) {
        await updateSettings({ lastBackupAt: Math.max(picked.summary.exportedAt, (await getSettings()).lastBackupAt) })
      }
      const changed = result.added + result.updated
      if (mode === 'merge' && changed === 0) {
        toast('Nothing new in this backup')
      } else {
        toast(mode === 'replace' ? 'Backup loaded' : `Backup merged: ${formatNumber(changed)} ${changed === 1 ? 'record' : 'records'} added or updated`, {
          duration: 12_000,
          action: { label: 'Undo', onClick: () => void undoWith(snapshot, before.lastBackupAt)() },
        })
      }
      if (alive.current) setPicked(null)
      void refreshStorage()
    } catch (error) {
      if (alive.current) {
        setPicked(null)
        setProblem({ title: 'The backup was not imported', text: problemText(error) })
      }
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  // ---------------------------------------------------------------- storage, sample data, erase

  const askToPersist = async () => {
    setBusy('persist')
    const granted = await requestPersistentStorage()
    if (!alive.current) return
    setPersisted(granted)
    setBusy(null)
    toast(granted ? 'The browser will keep Ember\u2019s data' : 'The browser did not agree. Adding Ember to the Home Screen usually settles it.')
  }

  /** Sample data is only loaded onto a phone with nothing of the person's own: mixed in, it could not be taken out again. */
  const explainOwnData = async () => {
    const exportFirst = await confirm({
      title: 'Your own data is on this phone',
      body: 'Sample data would mix with your meals, weigh-ins and band data, and could not be taken out again. To look around with it, export a backup, erase everything, then choose "Look around with sample data". Importing the backup afterwards with Replace brings your data back. Backups leave out AI keys, so paste yours in again then.',
      confirmLabel: 'Export a backup',
      cancelLabel: 'Close',
    })
    if (exportFirst) void prepareExport()
  }

  const loadSample = async () => {
    if (await hasOwnData().catch(() => false)) {
      await explainOwnData()
      return
    }
    const sure = await confirm({
      title: 'Load sample data?',
      body: 'Six weeks of sample meals, workouts, weigh-ins and band data are loaded, with a sample profile.',
      confirmLabel: 'Load sample data',
    })
    if (!sure) return
    setBusy('sample')
    try {
      const before = await getSettings()
      const snapshot = await exportBackup()
      await seedDemoData()
      forgetAllChanges()
      toast('Sample data loaded', { duration: 12_000, action: { label: 'Undo', onClick: () => void undoWith(snapshot, before.lastBackupAt)() } })
      void refreshStorage()
    } catch (error) {
      if (error instanceof OwnDataError) void explainOwnData()
      else if (alive.current) setProblem({ title: 'The sample data could not be loaded', text: 'Storage on this device may be full. Free some space, then try again.' })
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  const erase = async () => {
    setBusy('erase')
    try {
      // Without a profile the app shows first-run setup; make sure it starts from a clean address.
      navigate('/today', { replace: true })
      await clearAllData()
      // Unsaved changes in other sections belonged to the data that is gone: they must not come back
      // over the next setup, nor hold updates back.
      forgetAllChanges()
    } catch {
      if (alive.current) {
        setBusy(null)
        setErasing(false)
        setProblem({ title: 'Nothing was erased', text: 'The browser refused the request. Close other tabs that have Ember open, then try again.' })
      }
    }
  }

  const lastBackup = settings?.lastBackupAt ?? 0
  const sharable = exported ? canShareFile(exported.file) : false
  return (
    <SectionPage title="Data and backup">
      <p className="t-muted">Everything you log lives on this device only. A backup is the one way to keep a copy or to move to another phone.</p>

      {problem ? <Banner kind="critical" title={problem.title}>{problem.text}</Banner> : null}

      <Section title="Backup" variant="list">
        <Rows>
          <ListRow
            title="Export a backup"
            subtitle="One file, photos included"
            leading={<Upload size={22} strokeWidth={2.1} aria-hidden="true" />}
            disabled={busy !== null}
            aria-busy={busy === 'export' || undefined}
            end={busy === 'export' ? 'Preparing' : undefined}
            onClick={() => void prepareExport()}
          />
          <ListRow
            title="Import a backup"
            subtitle="You see what is in the file first"
            leading={<Download size={22} strokeWidth={2.1} aria-hidden="true" />}
            disabled={busy !== null}
            end={busy === 'read' ? 'Reading' : undefined}
            onClick={() => fileInput.current?.click()}
          />
          <Row label="Last backup" value={settings === undefined ? '\u00a0' : lastBackup > 0 ? `${formatMonthDay(toISODate(lastBackup))}, ${formatTime(lastBackup)}` : 'Never'} />
        </Rows>
      </Section>
      <input
        ref={fileInput}
        className="settings-file"
        type="file"
        accept="application/json,.json"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const file = e.target.files?.[0]
          // Clearing the input lets the same file be picked again after a failed try.
          e.target.value = ''
          void readPicked(file)
        }}
      />

      <Section title="Storage" variant="list">
        {storage === undefined || persisted === undefined ? (
          <div style={{ padding: 'var(--s4) 0' }}>
            <Skeleton height={72} />
          </div>
        ) : (
          <Rows>
            <Row label="Used on this device" value={storage ? (storage.quotaBytes > 0 ? `${formatBytes(storage.usedBytes)} of ${formatBytes(storage.quotaBytes)}` : formatBytes(storage.usedBytes)) : 'Not reported by this browser'} />
            <Row label="Kept when space runs low" value={persisted ? 'Yes' : 'Not promised'} />
            {persisted ? null : (
              <ListRow
                title="Ask the browser to keep it"
                subtitle="Stops automatic clean-up"
                leading={<ShieldCheck size={22} strokeWidth={2.1} aria-hidden="true" />}
                disabled={busy !== null}
                onClick={() => void askToPersist()}
              />
            )}
          </Rows>
        )}
      </Section>

      <Section title="Start over" variant="list">
        <Rows>
          <ListRow
            title="Load sample data"
            subtitle="Six weeks of made-up logs"
            leading={<FlaskConical size={22} strokeWidth={2.1} aria-hidden="true" />}
            disabled={busy !== null}
            end={busy === 'sample' ? 'Loading' : undefined}
            onClick={() => void loadSample()}
          />
          <ListRow
            title="Erase everything"
            subtitle="All data on this device"
            leading={<Trash2 size={22} strokeWidth={2.1} aria-hidden="true" />}
            disabled={busy !== null}
            onClick={() => {
              setEraseWord('')
              setErasing(true)
            }}
          />
        </Rows>
      </Section>

      <Sheet
        open={exported !== null}
        onClose={() => setExported(null)}
        title="Backup ready"
        footer={
          exported ? (
            <div className="stack stack--tight">
              {sharable ? (
                <Button variant="primary" size="lg" block icon={<Share size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void share(exported.file)}>
                  Share backup file
                </Button>
              ) : null}
              <Button variant={sharable ? 'ghost' : 'primary'} size={sharable ? 'md' : 'lg'} block icon={<Download size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void save(exported.file)}>
                {sharable ? 'Download instead' : 'Save backup file'}
              </Button>
            </div>
          ) : undefined
        }
      >
        {exported ? (
          <div className="stack">
            <p className="t-muted">
              {exported.file.name}, {formatBytes(exported.file.size)}. Keep it somewhere other than this phone: Files, iCloud Drive, or send it to yourself.
            </p>
            <SummaryRows summary={exported.summary} />
            <p className="t-small t-muted">Settings are included. API keys are not, so a key has to be pasted again after importing on another device.</p>
          </div>
        ) : null}
      </Sheet>

      <Sheet
        open={picked !== null}
        onClose={() => setPicked(null)}
        title="Import a backup"
        dismissible={busy !== 'import'}
        footer={
          <Button variant={mode === 'replace' ? 'danger' : 'primary'} size="lg" block disabled={mode === null} loading={busy === 'import'} onClick={() => void runImport()}>
            {mode === 'replace' ? 'Replace what is here' : mode === 'merge' ? 'Merge into this device' : 'Choose merge or replace'}
          </Button>
        }
      >
        {picked ? (
          <div className="stack">
            <p className="t-muted">
              {picked.name}
              {picked.summary.exportedAt > 0 ? `, exported ${formatDayLong(toISODate(picked.summary.exportedAt))} at ${formatTime(picked.summary.exportedAt)}` : ''}. Nothing has been changed yet.
            </p>
            <SummaryRows summary={picked.summary} />
            <Choices label="How to import" value={mode} options={MODE_OPTIONS} onChange={setMode} />
            <p className="t-small t-muted">API keys on this device are kept either way.</p>
          </div>
        ) : null}
      </Sheet>

      <Sheet
        open={erasing}
        onClose={() => setErasing(false)}
        title="Erase everything"
        dismissible={busy !== 'erase'}
        footer={
          <Button variant="danger" size="lg" block disabled={eraseWord.trim() !== 'ERASE'} loading={busy === 'erase'} onClick={() => void erase()}>
            Erase everything
          </Button>
        }
      >
        <div className="stack">
          <p className="t-muted">
            This removes your profile, every meal, workout, weigh-in and photo, all band data, your settings and your API keys from this device. It cannot be undone. Export a backup first if you may want any of it back.
          </p>
          <TextField label="Type ERASE to confirm" value={eraseWord} onChange={setEraseWord} autoCapitalize="characters" autoCorrect="off" spellCheck={false} enterKeyHint="done" />
        </div>
      </Sheet>
    </SectionPage>
  )
}
