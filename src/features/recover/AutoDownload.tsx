import { band, useBandValue } from '@/band'
import { Card, SettingRow, Toggle } from '@/ui'
import { AUTO_DOWNLOAD_NOTE, AUTO_DOWNLOAD_TITLE, autoDownloadLine } from './logic'

/** The automatic-download switch, kept on this device, with what it does not do and why it did not start on the connection. */
export function AutoDownloadCard({ connected }: { connected: boolean }) {
  const autoSync = useBandValue((s) => s.autoSync)
  const line = autoDownloadLine(autoSync, connected)
  return (
    <Card>
      <div className="recover-switch">
        <SettingRow
          title={AUTO_DOWNLOAD_TITLE}
          description={
            <>
              {AUTO_DOWNLOAD_NOTE}
              {line ? <span className="recover-why">{line}</span> : null}
            </>
          }
        >
          <Toggle label={AUTO_DOWNLOAD_TITLE} checked={autoSync.enabled} onChange={(on) => band.actions.setAutoSync(on)} />
        </SettingRow>
      </div>
    </Card>
  )
}
