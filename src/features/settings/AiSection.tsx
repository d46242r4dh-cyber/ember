import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { configuredProviders, PROVIDER_INFO, testProvider, type ProviderTest } from '@/ai'
import { ExternalButton, KeyField, NumberedSteps } from '@/features/onboarding/parts'
import { formatDay, formatTime, toISODate } from '@/lib/dates'
import { setKv, updateAiProvider, updateSettings, useKv, useSettings } from '@/lib/settings'
import type { AiProviderId, AiProviderSettings, Settings } from '@/lib/types'
import { Banner, Button, Card, IconButton, SelectField, Skeleton, Tag, TextField, useToast } from '@/ui'
import { Disclosure, SectionPage } from './parts'

/**
 * The outcome of the last "Check key" for a provider, remembered so the status
 * survives leaving the page. Kept in the kv table under an 'ai:' key, which
 * marks it as a cache: it is never part of a backup. The key itself is not
 * stored here, only a fingerprint that says which key the result was for.
 */
export interface CheckRecord {
  ok: boolean
  message: string
  models?: string[]
  at: number
  /** Fingerprint of the key (and address) that was checked. */
  keyTag: string
  /** The model setting at the time of the check. */
  forModel: string
}

export function checkRecordKey(id: AiProviderId): string {
  return `ai:check:${id}`
}

/** A short, non-reversible fingerprint (djb2) of a provider's key and address, to tell whether a check still applies. */
export function keyTag(config: Pick<AiProviderSettings, 'apiKey' | 'baseUrl'>): string {
  const text = `${config.apiKey.trim()}\n${(config.baseUrl ?? '').trim()}`
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
  return `${text.length}:${(hash >>> 0).toString(36)}`
}

type Status = 'none' | 'incomplete' | 'ready' | 'problem'

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

interface ProviderCardProps {
  id: AiProviderId
  config: AiProviderSettings
  /** Position in the order, from 1. */
  rank: number
  count: number
  /** True when the provider has everything it needs to be used. */
  usable: boolean
  defaultOpen: boolean
  onMove: (by: -1 | 1) => void
}

function ProviderCard({ id, config, rank, count, usable, defaultOpen, onMove }: ProviderCardProps) {
  const info = PROVIDER_INFO[id]
  const toast = useToast()
  const record = useKv<CheckRecord | null>(checkRecordKey(id), null)
  const [open, setOpen] = useState(defaultOpen)
  const [key, setKey] = useState(config.apiKey)
  const [baseUrl, setBaseUrl] = useState(config.baseUrl ?? '')
  const [model, setModel] = useState(config.model)
  const [checking, setChecking] = useState(false)
  const alive = useRef(true)
  const custom = info.needsBaseUrl

  // What is stored wins over the fields whenever it changes from outside (an undo, a check).
  useEffect(() => setKey(config.apiKey), [config.apiKey])
  useEffect(() => setBaseUrl(config.baseUrl ?? ''), [config.baseUrl])
  useEffect(() => setModel(config.model), [config.model])

  /** The fields as they would be stored. */
  const typed = (): AiProviderSettings => ({ apiKey: key.trim(), model: custom ? model.trim() : config.model, ...(custom ? { baseUrl: baseUrl.trim() } : {}) })
  const unsaved = () => {
    const next = typed()
    return next.apiKey !== config.apiKey || next.model !== config.model || (custom && next.baseUrl !== (config.baseUrl ?? ''))
  }
  /** Store what is in the fields. Called when a field is left, so nothing typed is lost. */
  const commit = async () => {
    if (unsaved()) await updateAiProvider(id, typed())
  }
  const latest = useRef(commit)
  latest.current = commit
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      void latest.current()
    }
  }, [])

  const applies = record !== undefined && record !== null && record.keyTag === keyTag(config)
  const current = applies && record.forModel === config.model
  const status: Status = !config.apiKey ? 'none' : !usable ? 'incomplete' : current && !record.ok ? 'problem' : 'ready'
  const models = applies && record.models ? record.models : []
  const modelOptions = [{ value: '', label: 'Automatic (recommended)' }, ...[...new Set([...(config.model ? [config.model] : []), ...models])].map((m) => ({ value: m, label: m }))]

  const check = async () => {
    const config = typed()
    setChecking(true)
    let result: ProviderTest
    try {
      await updateAiProvider(id, config)
      result = await testProvider(id, config)
    } catch {
      result = { ok: false, message: 'The check could not run. Make sure you are online, then try again.' }
    }
    const next: CheckRecord = { ok: result.ok, message: result.message, ...(result.models ? { models: result.models } : {}), at: Date.now(), keyTag: keyTag(config), forModel: config.model }
    await setKv(checkRecordKey(id), next).catch(() => undefined)
    if (alive.current) setChecking(false)
  }

  const remove = async () => {
    const previous = config.apiKey
    await updateAiProvider(id, { apiKey: '' })
    toast(`${info.name} key removed`, { action: { label: 'Undo', onClick: () => void updateAiProvider(id, { apiKey: previous }) } })
  }

  return (
    <Card>
      <div className="stack">
        <div className="stack stack--tight">
          <div className="settings-provider__head">
            <span className="settings-provider__rank t-num" aria-label={`Tried ${rank === 1 ? 'first' : `number ${rank}`}`}>{rank}</span>
            <h2 className="settings-provider__name t-h3">{info.name}</h2>
            <div className="settings-provider__order">
              <IconButton label={`Move ${info.name} up`} disabled={rank === 1} onClick={() => onMove(-1)}>
                <ArrowUp size={20} strokeWidth={2.2} aria-hidden="true" />
              </IconButton>
              <IconButton label={`Move ${info.name} down`} disabled={rank === count} onClick={() => onMove(1)}>
                <ArrowDown size={20} strokeWidth={2.2} aria-hidden="true" />
              </IconButton>
            </div>
          </div>
          <div>
            {status === 'ready' ? <Tag tone="good">Ready</Tag> : status === 'problem' ? <Tag tone="critical">Problem</Tag> : status === 'incomplete' ? <Tag tone="warn">Not finished</Tag> : <Tag>No key</Tag>}
          </div>
          <p className="t-small t-muted">
            {status === 'none'
              ? info.free
              : status === 'incomplete'
                ? 'It also needs a base URL and a model name before it can be used.'
                : current
                  ? `Checked ${formatDay(toISODate(record.at)).toLowerCase()} at ${formatTime(record.at)}.${open ? '' : ` ${record.message}`}`
                  : 'The key is saved and has not been checked yet.'}
          </p>
        </div>

        <Disclosure title={open ? 'Hide setup' : config.apiKey ? 'Key and setup' : 'Set up'} open={open} onToggle={() => setOpen((o) => !o)}>
          <NumberedSteps steps={info.steps} />
          {info.keyUrl ? <ExternalButton href={info.keyUrl}>Open {hostOf(info.keyUrl)}</ExternalButton> : null}
          {custom ? (
            <>
              <TextField label="Base URL" value={baseUrl} onChange={setBaseUrl} onBlur={() => void commit()} placeholder="https://example.com/v1" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
              <TextField label="Model" value={model} onChange={setModel} onBlur={() => void commit()} placeholder="As the service lists it" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
            </>
          ) : null}
          <KeyField label="API key" value={key} onChange={setKey} onBlur={() => void commit()} hint={info.keyHint} {...(config.apiKey ? { onRemove: () => void remove() } : {})} />
          {custom ? null : (
            <SelectField
              label="Model"
              value={config.model}
              options={modelOptions}
              onChange={(next) => void updateAiProvider(id, { model: next })}
              disabled={modelOptions.length === 1}
              hint={models.length > 0 ? 'Automatic picks the best model the key can use and falls back when one is busy.' : 'Check the key to see the models it can use.'}
            />
          )}
          {current && !checking ? (
            <Banner kind={record.ok ? 'good' : 'critical'} title={record.ok ? 'The key works' : 'The check did not pass'}>
              {record.message}
            </Banner>
          ) : null}
          <Button block loading={checking} disabled={!key.trim()} onClick={() => void check()}>
            Check key
          </Button>
          <p className="t-small t-muted">{info.privacy}</p>
        </Disclosure>
      </div>
    </Card>
  )
}

function moved(order: readonly AiProviderId[], id: AiProviderId, by: -1 | 1): AiProviderId[] {
  const next = [...order]
  const from = next.indexOf(id)
  const to = from + by
  const other = next[to]
  if (from === -1 || other === undefined) return next
  next[to] = id
  next[from] = other
  return next
}

function Providers({ settings }: { settings: Settings }) {
  const order = settings.ai.order
  const usable = configuredProviders(settings)
  const anyKey = order.some((id) => settings.ai.providers[id].apiKey)
  // Decided once, so a card does not fold away while the person is typing into it.
  const [openFirst] = useState(!anyKey)
  return (
    <>
      {order.map((id, i) => (
        <ProviderCard
          key={id}
          id={id}
          config={settings.ai.providers[id]}
          rank={i + 1}
          count={order.length}
          usable={usable.includes(id)}
          defaultOpen={openFirst && i === 0}
          onMove={(by) => void updateSettings({ ai: { ...settings.ai, order: moved(order, id, by) } })}
        />
      ))}
    </>
  )
}

/** Settings, Photo estimates: the AI providers, their keys and the order they are tried in. */
export function AiSection() {
  const settings = useSettings()
  return (
    <SectionPage title="Photo estimates">
      <div className="settings-prose t-muted">
        <p>Estimates from a photo or a description are made by an AI service you choose, with a key that is yours.</p>
        <p>Keys are stored only on this device. They are never part of a backup, and they are sent nowhere except to the service they belong to.</p>
        <p>Services are tried from the top down. One without a key is skipped.</p>
      </div>
      {settings ? (
        <Providers settings={settings} />
      ) : (
        <>
          <Skeleton height={150} />
          <Skeleton height={150} />
        </>
      )}
    </SectionPage>
  )
}
