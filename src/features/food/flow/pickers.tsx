import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Globe, PenLine, Search, SquarePen, Trash2 } from 'lucide-react'
import { isAbortError, OffError } from '@/lib/food/off'
import { defaultAmount, hitToItem, nutrientsForHit, searchLocal, searchOnline, type FoodAmount, type FoodHit } from '@/lib/food/search'
import { useSavedFoods } from '@/lib/queries'
import type { FoodItem, Nutrients, SavedFood } from '@/lib/types'
import { formatKcal } from '@/lib/units'
import { Banner, Button, Chip, EmptyState, IconButton, ListRow, NumberField, Photo, Rows, SelectField, Skeleton, TextField, useToast } from '@/ui'
import { formatAmount, macroLine, switchUnit, unitChoicesForHit, type UnitChoice } from '../logic/amounts'
import { mealSummary } from '../logic/day'
import { deleteSavedFood, restoreSavedFood } from '../store'
import { NutrientFigure } from './parts'

// ================================================================ amount

export interface AmountPicker {
  hit: FoodHit | null
  choices: UnitChoice[]
  quantity: number | null
  unit: string
  /** Nutrients for the amount as typed; null while it does not resolve. */
  nutrients: Nutrients | null
  open: (hit: FoodHit) => void
  setQuantity: (quantity: number | null) => void
  setUnit: (unit: string) => void
  /** The item to add, or null while the amount is empty or zero. */
  item: () => FoodItem | null
}

/** State of the amount picker: one food, a quantity and a unit, with the nutrients worked out live. */
export function useAmountPicker(): AmountPicker {
  const [hit, setHit] = useState<FoodHit | null>(null)
  const [choices, setChoices] = useState<UnitChoice[]>([])
  const [amount, setAmount] = useState<{ quantity: number | null; unit: string }>({ quantity: null, unit: 'g' })

  const open = useCallback((next: FoodHit) => {
    const first = defaultAmount(next)
    const options = unitChoicesForHit(next)
    setHit(next)
    setChoices(options)
    setAmount({ quantity: first.quantity, unit: options[0]?.unit ?? first.unit })
  }, [])

  const usable = hit !== null && amount.quantity !== null && amount.quantity > 0
  const nutrients = usable && hit && amount.quantity !== null ? nutrientsForHit(hit, { quantity: amount.quantity, unit: amount.unit }) : null

  const setQuantity = useCallback((quantity: number | null) => setAmount((a) => ({ ...a, quantity })), [])

  const setUnit = useCallback(
    (unit: string) => {
      if (!hit) return
      setAmount((a) => {
        const from: FoodAmount = { quantity: a.quantity ?? 0, unit: a.unit }
        return a.quantity !== null && a.quantity > 0 ? switchUnit(hit, from, unit) : { quantity: a.quantity, unit }
      })
    },
    [hit],
  )

  const item = useCallback(() => {
    if (!hit || amount.quantity === null || !(amount.quantity > 0)) return null
    if (nutrientsForHit(hit, { quantity: amount.quantity, unit: amount.unit }) === null) return null
    return hitToItem(hit, { quantity: amount.quantity, unit: amount.unit })
  }, [hit, amount])

  return { hit, choices, quantity: amount.quantity, unit: amount.unit, nutrients, open, setQuantity, setUnit, item }
}

export function AmountBody({ ctl }: { ctl: AmountPicker }) {
  const [imageFailed, setImageFailed] = useState(false)
  const hit = ctl.hit
  if (!hit) return null
  const options = ctl.choices.map((choice) => ({ value: choice.unit, label: choice.label }))
  const single = options.length <= 1
  return (
    <div className="stack">
      <div className="food-product">
        {hit.imageUrl && !imageFailed ? <img src={hit.imageUrl} alt="" referrerPolicy="no-referrer" onError={() => setImageFailed(true)} /> : null}
        <div className="food-product__text">
          <div className="t-h2">{hit.name}</div>
          {hit.brand ? <div className="t-muted">{hit.brand}</div> : null}
        </div>
      </div>
      <div className={`food-amount${single ? ' food-amount--single' : ''}`}>
        {/* Remounted per unit so the field shows the converted number even while it has focus. */}
        <NumberField key={ctl.unit} label="Amount" value={ctl.quantity} onChange={ctl.setQuantity} decimals={2} min={0} max={100000} suffix={single ? ctl.unit : undefined} />
        {single ? null : <SelectField label="Unit" value={ctl.unit} options={options} onChange={ctl.setUnit} />}
      </div>
      {ctl.nutrients ? (
        <NutrientFigure label="This amount" nutrients={ctl.nutrients} />
      ) : (
        <p className="t-muted">Enter an amount to see its calories and macros.</p>
      )}
      {hit.source === 'off' ? <p className="food-source">Product data from Open Food Facts. Check it against the pack if it looks off.</p> : null}
      {hit.perMl ? <p className="food-source">This drink is labelled by volume, so amounts are in millilitres.</p> : null}
    </div>
  )
}

export function AmountFooter({ ctl, onAdd }: { ctl: AmountPicker; onAdd: (item: FoodItem, hit: FoodHit) => void }) {
  const ready = ctl.nutrients !== null
  return (
    <Button
      variant="primary"
      size="lg"
      block
      disabled={!ready}
      onClick={() => {
        const item = ctl.item()
        if (item && ctl.hit) onAdd(item, ctl.hit)
      }}
    >
      Add to meal
    </Button>
  )
}

// ================================================================ search

export type OnlineState =
  | { phase: 'idle' }
  | { phase: 'loading'; query: string }
  | { phase: 'done'; query: string; hits: FoodHit[] }
  | { phase: 'failed'; query: string; message: string }

export interface FoodSearch {
  query: string
  setQuery: (query: string) => void
  /** Local results for the current query; undefined until the first answer. */
  local: FoodHit[] | undefined
  online: OnlineState
  searchOnline: () => Promise<void>
  showOnline: (state: OnlineState) => void
}

/** Shortest gap between two online searches for the same text: a double tap or a held Enter key sends one request. */
const ONLINE_DEBOUNCE_MS = 800

/** State of food search: instant local results on every keystroke, Open Food Facts only when asked. */
export function useFoodSearch(): FoodSearch {
  const [query, setQuery] = useState('')
  const [local, setLocal] = useState<FoodHit[] | undefined>(undefined)
  const [online, setOnline] = useState<OnlineState>({ phase: 'idle' })
  const controller = useRef<AbortController | null>(null)
  const last = useRef<{ query: string; at: number }>({ query: '', at: 0 })

  useEffect(() => {
    let stale = false
    searchLocal(query, 30)
      .then((hits) => {
        if (!stale) setLocal(hits)
      })
      .catch(() => {
        if (!stale) setLocal([])
      })
    return () => {
      stale = true
    }
  }, [query])

  useEffect(() => () => controller.current?.abort(), [])

  const runOnline = useCallback(async () => {
    const text = query.trim()
    if (text.length < 2) return
    const now = Date.now()
    if (last.current.query === text && now - last.current.at < ONLINE_DEBOUNCE_MS) return
    last.current = { query: text, at: now }
    controller.current?.abort()
    const own = new AbortController()
    controller.current = own
    setOnline({ phase: 'loading', query: text })
    try {
      const hits = await searchOnline(text, own.signal)
      if (!own.signal.aborted) setOnline({ phase: 'done', query: text, hits })
    } catch (e) {
      if (own.signal.aborted || isAbortError(e)) return
      setOnline({ phase: 'failed', query: text, message: e instanceof OffError ? e.message : 'The search did not work. Check your connection and try again.' })
    }
  }, [query])

  return { query, setQuery, local, online, searchOnline: runOnline, showOnline: setOnline }
}

const GROUPS: readonly { source: FoodHit['source']; caption: string }[] = [
  { source: 'saved', caption: 'Saved' },
  { source: 'recent', caption: 'Recent' },
  { source: 'staple', caption: 'Common foods' },
]

function HitRow({ hit, onPick }: { hit: FoodHit; onPick: (hit: FoodHit) => void }) {
  const amount = defaultAmount(hit)
  const nutrients = nutrientsForHit(hit, amount)
  const size = formatAmount(amount.quantity, amount.unit)
  return (
    <ListRow
      title={hit.name}
      subtitle={hit.brand ? `${hit.brand}, ${size}` : nutrients ? `${size}, ${macroLine(nutrients)}` : size}
      end={nutrients ? `${formatKcal(nutrients.kcal)} kcal` : undefined}
      onClick={() => onPick(hit)}
    />
  )
}

export function SearchBody({ ctl, onPick, onManual }: { ctl: FoodSearch; onPick: (hit: FoodHit) => void; onManual: () => void }) {
  const text = ctl.query.trim()
  const { local, online } = ctl
  const canGoOnline = text.length >= 2
  const onlineForThis = online.phase !== 'idle' && online.query === text
  const submit = (e: FormEvent) => {
    e.preventDefault()
    void ctl.searchOnline()
  }
  return (
    <div className="stack">
      <form className="food-search" role="search" onSubmit={submit}>
        <TextField
          label="Food or brand"
          type="search"
          value={ctl.query}
          onChange={ctl.setQuery}
          placeholder="Chicken breast, oat milk, granola"
          enterKeyHint="search"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={80}
          autoFocus
        />
      </form>

      {local === undefined ? (
        <Skeleton height={180} />
      ) : local.length === 0 ? (
        <p className="t-muted">
          {text === ''
            ? 'Type a food to search the built-in list of common foods. Foods you log will show up here for quick reuse.'
            : `Nothing in your foods or the built-in list matches “${text}”.`}
        </p>
      ) : (
        GROUPS.map(({ source, caption }) => {
          const hits = local.filter((hit) => hit.source === source)
          if (hits.length === 0) return null
          return (
            <section key={source} className="food-group" aria-label={caption}>
              <h3 className="food-caption">{caption}</h3>
              <Rows>
                {hits.map((hit) => (
                  <HitRow key={hit.key} hit={hit} onPick={onPick} />
                ))}
              </Rows>
            </section>
          )
        })
      )}

      {online.phase === 'done' || online.phase === 'failed' ? (
        <section className="food-group" aria-label="Packaged foods">
          <h3 className="food-caption">Packaged foods for “{online.query}”</h3>
          {online.phase === 'failed' ? (
            <Banner kind="warn" title="The online search did not finish">
              {online.message}
            </Banner>
          ) : online.hits.length === 0 ? (
            <p className="t-muted">Open Food Facts has no product with usable values for that. Try the brand name, or scan the barcode.</p>
          ) : (
            <>
              <Rows>
                {online.hits.map((hit) => (
                  <HitRow key={hit.key} hit={hit} onPick={onPick} />
                ))}
              </Rows>
              <p className="food-source">Results from Open Food Facts, a database kept by volunteers.</p>
            </>
          )}
        </section>
      ) : null}

      {canGoOnline && !(onlineForThis && online.phase === 'done') ? (
        <Button block loading={online.phase === 'loading'} icon={<Globe size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void ctl.searchOnline()}>
          {online.phase === 'loading' ? 'Searching packaged foods' : 'Search packaged foods online'}
        </Button>
      ) : null}

      {text !== '' ? (
        <Button variant="ghost" block icon={<PenLine size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={onManual}>
          Enter “{text.length > 24 ? `${text.slice(0, 24)}…` : text}” by hand
        </Button>
      ) : null}
    </div>
  )
}

// ================================================================ saved

/** Most used first; ties go to the one used most recently. */
function byUse(a: SavedFood, b: SavedFood): number {
  return (b.uses ?? 0) - (a.uses ?? 0) || (b.lastUsed ?? 0) - (a.lastUsed ?? 0)
}

export function SavedBody({
  slotLabel,
  onLog,
  onAdjust,
  onSearch,
  onManual,
}: {
  /** "lunch", for the button names. */
  slotLabel: string
  onLog: (saved: SavedFood) => void
  onAdjust: (saved: SavedFood) => void
  onSearch: () => void
  onManual: () => void
}) {
  const saved = useSavedFoods()
  const toast = useToast()
  const [managing, setManaging] = useState(false)

  if (saved === undefined) return <Skeleton height={220} />

  if (saved.length === 0) {
    return (
      <EmptyState
        title="No saved meals yet"
        action={
          <div className="food-empty__more">
            <Chip onClick={onSearch}>
              <Search size={16} strokeWidth={2.2} aria-hidden="true" />
              Search foods
            </Chip>
            <Chip onClick={onManual}>
              <PenLine size={16} strokeWidth={2.2} aria-hidden="true" />
              Enter it by hand
            </Chip>
          </div>
        }
      >
        Meals you eat often can be added here in one tap. To save one, turn on “Keep as a saved meal” when you log it.
      </EmptyState>
    )
  }

  const remove = async (food: SavedFood) => {
    const removed = await deleteSavedFood(food.id)
    if (!removed) return
    toast(`${removed.name} removed from saved meals`, { action: { label: 'Undo', onClick: () => void restoreSavedFood(removed) } })
  }

  return (
    <div className="stack">
      <div className="split">
        <p className="t-small t-muted grow">{managing ? 'Remove the ones you no longer eat.' : `Tap a meal to add it to ${slotLabel}.`}</p>
        <Button size="sm" variant="ghost" onClick={() => setManaging((on) => !on)}>
          {managing ? 'Done' : 'Edit list'}
        </Button>
      </div>
      <div>
        {[...saved].sort(byUse).map((food) => (
          <div key={food.id} className="food-saved">
            <ListRow
              title={food.name}
              subtitle={mealSummary({ title: food.name, items: food.items })}
              leading={food.photoId ? <Photo photoId={food.photoId} alt="" size={44} /> : undefined}
              leadingTile={false}
              end={`${formatKcal(food.totals.kcal)} kcal`}
              aria-label={`Add ${food.name} to ${slotLabel}, ${formatKcal(food.totals.kcal)} kilocalories`}
              disabled={managing}
              onClick={() => onLog(food)}
            />
            {managing ? (
              <IconButton label={`Remove ${food.name} from saved meals`} onClick={() => void remove(food)}>
                <Trash2 size={20} strokeWidth={2.1} aria-hidden="true" />
              </IconButton>
            ) : (
              <IconButton label={`Change ${food.name} before adding`} onClick={() => onAdjust(food)}>
                <SquarePen size={20} strokeWidth={2.1} aria-hidden="true" />
              </IconButton>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
