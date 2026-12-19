/**
 * One Ember tab owns the band.
 *
 * On an iPhone, Safari's beacio extension keeps one Bluetooth link to the band for the whole
 * browser, and every tab that connected gets every notification. Two tabs talking to the band at
 * once confuse it: two acknowledgements for one batch, live heart rate switched on twice every
 * 30 s (PROTOCOL.md, the owner's first log). So a page holds the Web Lock "ember-band" for as
 * long as it is connecting or connected to a real band (the simulator needs none), and tabs talk
 * over the BroadcastChannel "ember-band":
 *
 * - A page that wants the band takes the lock when it is free. When another tab holds it, the
 *   page asks; the holder lets go (closes its link, then releases the lock) unless it is
 *   downloading history, in which case it answers "busy" with its progress. A holder that does
 *   not answer within about 1.5 s is taken to be suspended (an iPhone suspends background tabs),
 *   and a visible page then takes the lock from it.
 * - "Use the band here" takes the lock at once, even from a tab that is downloading.
 * - A tab that loses the lock stops at once: the client asks isOwner() immediately before every
 *   write, acknowledgements included, and again as the write leaves the transport's queue. A page
 *   that was hidden also asks the lock manager (confirm()) as the write leaves the queue (just
 *   before the write, for a transport without a queue), because a page resumed by iOS can run an
 *   old timer, or finish a write queued before it was suspended, before it hears that the lock is
 *   gone. Writes waiting together share one question. The lock manager listing another tab, or no
 *   tab at all, as the holder then counts as lost.
 * - A tab that hands the band over says "released" only once its lock is free; the asking tab
 *   still looks for the free lock for about a second before it gives up.
 *
 * Without Web Locks, tabs fall back to announcing on the channel and yielding to the newest
 * claim; with neither, every page may use the band, as before this file existed. The lock
 * manager, the channel and the page's visibility are passed in, so tests can run two owners
 * against fakes in one process.
 */

/** Name of the Web Lock and of the BroadcastChannel. */
export const OWNER_LOCK = 'ember-band'
/** How long a page waits for the tab holding the band to answer before it takes the band. */
export const ANSWER_WAIT_MS = 1500
/**
 * How long a check waits for navigator.locks.query(). A lock manager that does not answer is no
 * evidence either way, and must never hold up a connection or a write.
 */
const QUERY_WAIT_MS = 1000
/**
 * After a tab answers "released", how often and how far apart the asking page looks for the
 * free lock again: a lock manager in another process can show the lock free a moment later.
 */
const RELEASED_RETRIES = 5
const RELEASED_RETRY_MS = 200
/** How long a page waits for its own release to finish before it asks for the band again. */
const OWN_RELEASE_WAIT_MS = 1000

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Who has the band, as far as this page knows. */
export type BandOwner = 'this-tab' | 'other-tab' | 'none'

/** 'locks': Web Locks and the channel. 'channel': announce and yield. 'none': every page may use the band. */
export type OwnershipMode = 'locks' | 'channel' | 'none'

/** The options of navigator.locks.request() this file uses. */
export interface LockOptionsLike {
  ifAvailable?: boolean
  steal?: boolean
}

export interface LockInfoLike {
  name?: string
  clientId?: string
}

/** The part of navigator.locks this file uses; a fake in tests. */
export interface LockManagerLike {
  request(name: string, options: LockOptionsLike, callback: (lock: unknown) => unknown): Promise<unknown>
  query?(): Promise<{ held?: readonly LockInfoLike[] }>
}

/** The part of a BroadcastChannel this file uses; a fake in tests. */
export interface ChannelLike {
  post(message: unknown): void
  /** Calls `handler` with every message another page posts. */
  listen(handler: (message: unknown) => void): void
  close(): void
}

/** What the page offers. */
export interface OwnershipEnv {
  /** navigator.locks, or null where the browser has none. */
  locks: LockManagerLike | null
  /** Opens the hand-over channel; null where the browser has no BroadcastChannel. */
  openChannel: (() => ChannelLike) | null
  /** True while the page is visible. */
  visible: () => boolean
  now?: () => number
  /** How long to wait for the holder's answer; ANSWER_WAIT_MS by default. */
  answerWaitMs?: number
  /** This page's id, shared with the log; random by default. */
  tabId?: string
}

/** What the owner tells the page it works for. */
export interface OwnershipHooks {
  /** Another tab took the band: stop at once and write nothing more. Called once per loss. */
  lost(why: string): void
  /**
   * Another tab asks for the band. Answer busy while a download runs; otherwise close the link
   * without writing anything and answer not busy (the owner then releases the lock and says so).
   */
  asked(): { busy: true; records: number } | { busy: false }
  /** What this page knows about the band's owner changed. */
  changed(): void
  note(text: string): void
}

export type AcquireResult =
  | { ok: true; how: 'free' | 'already' | 'handed-over' | 'taken' | 'unguarded' }
  /** Another tab is downloading and keeps the band. */
  | { ok: false; why: 'busy'; records: number }
  /** Another tab keeps the band (it answered but another page was quicker, or this page is hidden and may not take it). */
  | { ok: false; why: 'in-use' }

/** What another tab said about itself. */
export interface OtherTab {
  tab: string
  downloading: boolean
  records: number
}

type Message =
  | { kind: 'ask'; from: string; id: string }
  | { kind: 'busy'; from: string; to: string; id: string; records: number }
  | { kind: 'released'; from: string; to: string; id: string }
  | { kind: 'taken'; from: string; at: number }
  | { kind: 'status'; from: string; holds: boolean; downloading: boolean; records: number }
  | { kind: 'who'; from: string }

type Answer = Extract<Message, { kind: 'busy' | 'released' }>

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

/** Reads a message from another page defensively: anything that is not one of ours is dropped. */
function parse(raw: unknown): Message | null {
  if (typeof raw !== 'object' || raw === null) return null
  const m = raw as Record<string, unknown>
  if (m.app !== OWNER_LOCK || !text(m.from)) return null
  const from = m.from
  switch (m.kind) {
    case 'ask':
      return text(m.id) ? { kind: 'ask', from, id: m.id } : null
    case 'busy':
      return text(m.to) && text(m.id) ? { kind: 'busy', from, to: m.to, id: m.id, records: count(m.records) } : null
    case 'released':
      return text(m.to) && text(m.id) ? { kind: 'released', from, to: m.to, id: m.id } : null
    case 'taken':
      return typeof m.at === 'number' && Number.isFinite(m.at) ? { kind: 'taken', from, at: m.at } : null
    case 'status':
      return { kind: 'status', from, holds: m.holds === true, downloading: m.downloading === true, records: count(m.records) }
    case 'who':
      return { kind: 'who', from }
    default:
      return null
  }
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : 'Error'
}

/** A short random id: four lowercase letters and digits. */
export function randomTabId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = new Uint8Array(4)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  let id = ''
  for (const byte of bytes) id += alphabet[byte % alphabet.length]
  return id
}

/** The browser's own locks, channel and visibility; null outside a page (tests, server rendering). */
export function browserOwnershipEnv(tabId?: string): OwnershipEnv | null {
  if (typeof document === 'undefined' || typeof navigator === 'undefined') return null
  const manager = (navigator as Navigator & { locks?: LockManager }).locks
  const locks: LockManagerLike | null =
    manager && typeof manager.request === 'function'
      ? {
          request: (name, options, callback) => manager.request(name, options, callback),
          query: typeof manager.query === 'function' ? () => manager.query() : undefined,
        }
      : null
  const openChannel =
    typeof BroadcastChannel === 'function'
      ? (): ChannelLike => {
          const channel = new BroadcastChannel(OWNER_LOCK)
          return {
            post: (message) => channel.postMessage(message),
            listen: (handler) => channel.addEventListener('message', (event) => handler(event.data)),
            close: () => channel.close(),
          }
        }
      : null
  return { locks, openChannel, visible: () => document.visibilityState === 'visible', tabId }
}

/** This page's claim on the band. */
export class BandOwnership {
  readonly mode: OwnershipMode
  readonly tabId: string
  private readonly env: OwnershipEnv
  private readonly hooks: OwnershipHooks
  private readonly now: () => number
  private readonly answerWaitMs: number
  private holding = false
  /** Bumped for every lock this page is granted; a stolen lock reports only if it is still the current one. */
  private grant = 0
  private releaseLock: (() => void) | null = null
  /** Settles once the lock manager has let go of this page's lock. */
  private settled: Promise<unknown> | null = null
  /** The release under way: resolves once the lock is free and the other tabs were told. */
  private releasing: Promise<void> | null = null
  private clientId: string | null = null
  private acquiredAt = 0
  /** The page was hidden since ownership was last confirmed with the lock manager. */
  private hiddenSinceCheck = false
  /** The question to the lock manager under way for confirm(), shared by every write that asks meanwhile. */
  private checking: Promise<boolean> | null = null
  private other: OtherTab | null = null
  private channel: ChannelLike | null = null
  private readonly waiting = new Map<string, (answer: Answer) => void>()
  private queue: Promise<unknown> = Promise.resolve()
  private status = { downloading: false, records: 0 }

  constructor(env: OwnershipEnv | null, hooks: OwnershipHooks) {
    this.env = env ?? { locks: null, openChannel: null, visible: () => true }
    this.hooks = hooks
    this.mode = env?.locks ? 'locks' : env?.openChannel ? 'channel' : 'none'
    this.tabId = env?.tabId ?? randomTabId()
    this.now = env?.now ?? (() => Date.now())
    this.answerWaitMs = env?.answerWaitMs ?? ANSWER_WAIT_MS
  }

  /**
   * True when this page may write to a real band now. Synchronous, so it can be asked
   * immediately before every write. Always true in 'none' mode.
   */
  isOwner(): boolean {
    return this.mode === 'none' || this.holding
  }

  /** True while this page holds the band (in every mode, so the screen can say who has it). */
  holds(): boolean {
    return this.holding
  }

  /** The tab that has the band, when it is another one, as far as this page knows. */
  otherTab(): OtherTab | null {
    return this.holding ? null : this.other
  }

  /** Who has the band, for the screen. */
  owner(): BandOwner {
    if (this.holding) return 'this-tab'
    return this.other ? 'other-tab' : 'none'
  }

  /**
   * Confirms ownership before a write. True or false at once when nothing needs checking;
   * a promise when the page was hidden since the last check and the lock manager has to be
   * asked first. Resolves false, and reports the loss, when another tab holds the lock.
   */
  confirm(): boolean | Promise<boolean> {
    if (!this.isOwner()) return false
    if (this.mode !== 'locks' || !this.env.locks?.query) return true
    if (!this.hiddenSinceCheck && this.env.visible()) return true
    // Writes queued together share one question, so a lock manager that answers slowly delays
    // each of them once, not once per caller.
    if (this.checking) return this.checking
    const checking = this.check().finally(() => {
      if (this.checking === checking) this.checking = null
    })
    this.checking = checking
    return checking
  }

  /**
   * Asks the lock manager who holds the lock. The band counts as lost when it lists another
   * client as the holder, or lists no holder at all while this page held the lock all through
   * the question and has been listed before (its client id is known): then the lock was taken
   * while the page was suspended, and the tab that took it has let go since. An answer that may
   * predate this page's current lock (it was granted, or let go, while the question ran) decides
   * nothing.
   */
  private async check(): Promise<boolean> {
    const wasHolding = this.holding
    const grant = this.grant
    const snapshot = await this.queryLocks()
    if (snapshot) {
      const entry = snapshot.held?.find((lock) => lock.name === OWNER_LOCK)
      const sameLock = wasHolding && this.holding && grant === this.grant && this.clientId !== null
      if (sameLock && entry?.clientId && entry.clientId !== this.clientId) {
        this.lose('the lock manager says another tab holds the band')
      } else if (sameLock && !entry) {
        this.lose('the lock manager lists no tab holding the band, so this tab lost it while it was away')
      } else if (!this.holding && !entry && this.other) {
        // Nobody holds it: the tab that had it went away without saying so.
        this.other = null
        this.hooks.changed()
      }
    }
    if (this.env.visible()) this.hiddenSinceCheck = false
    return this.isOwner()
  }

  /** The locks the lock manager lists, or null when it cannot say within QUERY_WAIT_MS. Never rejects. */
  private queryLocks(): Promise<{ held?: readonly LockInfoLike[] } | null> {
    const locks = this.env.locks
    if (!locks?.query) return Promise.resolve(null)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), QUERY_WAIT_MS)
      const done = (snapshot: { held?: readonly LockInfoLike[] } | null): void => {
        clearTimeout(timer)
        resolve(snapshot)
      }
      try {
        locks.query!().then(done, () => done(null))
      } catch {
        done(null)
      }
    })
  }

  /** Learns which client the lock manager calls this page, so a later check can tell it from another tab. */
  private async learnClientId(mine: number): Promise<void> {
    const snapshot = await this.queryLocks()
    if (mine !== this.grant || !this.holding) return
    this.clientId = snapshot?.held?.find((entry) => entry.name === OWNER_LOCK)?.clientId ?? null
  }

  /** The page was hidden: the next write confirms ownership first. */
  pageHidden(): void {
    this.hiddenSinceCheck = true
  }

  /** The page is visible again: confirm ownership (and forget an owner that went away). */
  pageVisible(): void {
    if (this.mode === 'locks') void this.check()
  }

  /** Opens the channel and asks which tab has the band, so the screen can say so before any tap. */
  hello(): void {
    if (this.mode === 'none') return
    if (this.open()) this.post({ kind: 'who', from: this.tabId })
    if (this.mode === 'locks') void this.check()
  }

  /**
   * Gets the band for this page. `take` takes it even from a tab that is downloading ("Use the
   * band here"). Otherwise a free lock is taken at once, a holder is asked, and a holder that
   * does not answer in time is taken from only while this page is visible.
   */
  acquire(options: { take?: boolean } = {}): Promise<AcquireResult> {
    const run = this.queue.then(() => this.acquireNow(options.take === true))
    this.queue = run.catch(() => undefined)
    return run
  }

  private async acquireNow(take: boolean): Promise<AcquireResult> {
    if (this.holding) return { ok: true, how: 'already' }
    // This page's own lock may still be on its way out; asked for now, it would look held by another tab.
    const own = this.releasing
    if (own) await Promise.race([own.catch(() => undefined), wait(OWN_RELEASE_WAIT_MS)])
    if (this.holding) return { ok: true, how: 'already' }
    if (this.mode === 'none') {
      this.holding = true
      this.hooks.changed()
      return { ok: true, how: 'unguarded' }
    }
    this.open()
    if (this.mode === 'locks') {
      if (!take) {
        if (await this.lock(false)) return this.won('free')
        const answer = await this.ask()
        if (answer?.kind === 'busy') return this.refused(answer)
        if (answer?.kind === 'released') return (await this.lockAfterRelease()) ? this.won('handed-over') : { ok: false, why: 'in-use' }
        if (!this.env.visible()) return { ok: false, why: 'in-use' }
        this.hooks.note(`band: the tab that holds the band did not answer within ${(this.answerWaitMs / 1000).toFixed(1)} s (a suspended tab cannot); taking it`)
      }
      return (await this.lock(true)) ? this.won('taken') : { ok: false, why: 'in-use' }
    }
    // No Web Locks: ask whoever claimed the band, then claim it; the newest claim wins.
    if (!take && this.other) {
      const answer = await this.ask()
      if (answer?.kind === 'busy') return this.refused(answer)
      if (!answer && !this.env.visible()) return { ok: false, why: 'in-use' }
    }
    this.holding = true
    return this.won(take ? 'taken' : 'free')
  }

  private refused(answer: Extract<Answer, { kind: 'busy' }>): AcquireResult {
    this.other = { tab: answer.from, downloading: true, records: answer.records }
    this.hooks.changed()
    return { ok: false, why: 'busy', records: answer.records }
  }

  private won(how: 'free' | 'handed-over' | 'taken'): AcquireResult {
    this.acquiredAt = this.now()
    this.hiddenSinceCheck = false
    this.other = null
    this.status = { downloading: false, records: 0 }
    this.post({ kind: 'taken', from: this.tabId, at: this.acquiredAt })
    this.hooks.changed()
    return { ok: true, how }
  }

  /** Requests the Web Lock; resolves true once it is held. */
  private lock(steal: boolean): Promise<boolean> {
    const locks = this.env.locks
    if (!locks) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let mine = 0
      let release: () => void = () => undefined
      const held = new Promise<void>((done) => {
        release = done
      })
      const options: LockOptionsLike = steal ? { steal: true } : { ifAvailable: true }
      const request = locks.request(OWNER_LOCK, options, async (lock) => {
        if (!lock) {
          resolve(false)
          return undefined
        }
        mine = ++this.grant
        this.holding = true
        this.releaseLock = release
        this.clientId = null
        resolve(true)
        // Learnt in the background: a slow lock manager must not hold up the connection.
        void this.learnClientId(mine)
        await held
        return undefined
      })
      this.settled = request
      request.then(
        () => undefined,
        (error: unknown) => {
          if (mine === 0) {
            resolve(false)
            return
          }
          // Stolen: the lock manager rejects the holder's request with an AbortError.
          if (mine === this.grant) this.lose(`another tab took the band (${errorName(error)})`)
        },
      )
    })
  }

  /**
   * The holder said it let go of the band. A lock manager in another process can still list its
   * lock for a moment, so the free lock is looked for again for about a second before giving up.
   */
  private async lockAfterRelease(): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      if (await this.lock(false)) return true
      if (attempt >= RELEASED_RETRIES) return false
      await wait(RELEASED_RETRY_MS)
    }
  }

  /**
   * Lets go of the band: the lock is released and the other tabs are told. Safe to call when not
   * holding. While a release is still under way it returns that release, so a caller that goes on
   * to tell another tab the band is free (answer()) does so only once the lock really is free.
   */
  release(): Promise<void> {
    if (!this.holding) return this.releasing ?? Promise.resolve()
    this.holding = false
    this.grant += 1
    const release = this.releaseLock
    const settled = this.settled
    this.releaseLock = null
    this.settled = null
    release?.()
    const done = (async () => {
      // The lock is free once its request has settled; only then may another tab be told so.
      await settled?.catch(() => undefined)
      // Unless this page has taken the band again meanwhile.
      if (!this.holding) this.post({ kind: 'status', from: this.tabId, holds: false, downloading: false, records: 0 })
      this.hooks.changed()
    })()
    const tracked: Promise<void> = done.finally(() => {
      if (this.releasing === tracked) this.releasing = null
    })
    this.releasing = tracked
    return tracked
  }

  private lose(why: string): void {
    if (!this.holding) return
    this.holding = false
    this.grant += 1
    this.releaseLock?.()
    this.releaseLock = null
    this.settled = null
    this.other ??= { tab: '?', downloading: false, records: 0 }
    this.hooks.note(`band: ${why}; this tab stops and sends the band nothing more`)
    this.hooks.lost(why)
    this.hooks.changed()
  }

  /** Tells the other tabs whether this page is downloading, so they can say so instead of asking. */
  announce(downloading: boolean, records: number): void {
    this.status = { downloading, records }
    if (this.holding) this.post({ kind: 'status', from: this.tabId, holds: true, downloading, records })
  }

  /** Closes the channel; for tests. A pending question is then answered by its timeout. */
  dispose(): void {
    this.channel?.close()
    this.channel = null
  }

  private open(): boolean {
    if (this.channel) return true
    if (!this.env.openChannel) return false
    try {
      this.channel = this.env.openChannel()
      this.channel.listen((raw) => this.onMessage(raw))
      return true
    } catch {
      this.channel = null
      return false
    }
  }

  private post(message: Message): void {
    try {
      this.channel?.post({ app: OWNER_LOCK, ...message })
    } catch {
      // A closed channel: nobody to tell.
    }
  }

  private ask(): Promise<Answer | null> {
    const id = randomTabId() + randomTabId()
    return new Promise<Answer | null>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        resolve(null)
      }, this.answerWaitMs)
      this.waiting.set(id, (answer) => {
        clearTimeout(timer)
        this.waiting.delete(id)
        resolve(answer)
      })
      this.post({ kind: 'ask', from: this.tabId, id })
    })
  }

  private onMessage(raw: unknown): void {
    const message = parse(raw)
    if (!message || message.from === this.tabId) return
    switch (message.kind) {
      case 'ask':
        void this.answer(message)
        return
      case 'busy':
      case 'released':
        if (message.to === this.tabId) this.waiting.get(message.id)?.(message)
        return
      case 'taken':
        // A claim made after this page's own: the other tab has the band now.
        if (this.holding && (message.at > this.acquiredAt || (message.at === this.acquiredAt && message.from > this.tabId))) {
          this.other = { tab: message.from, downloading: false, records: 0 }
          this.lose('another tab took the band')
          return
        }
        if (!this.holding) {
          this.other = { tab: message.from, downloading: false, records: 0 }
          this.hooks.changed()
        }
        return
      case 'status':
        if (message.holds) {
          if (!this.holding) this.other = { tab: message.from, downloading: message.downloading, records: message.records }
        } else if (this.other?.tab === message.from) {
          this.other = null
        }
        this.hooks.changed()
        return
      case 'who':
        if (this.holding) this.post({ kind: 'status', from: this.tabId, holds: true, downloading: this.status.downloading, records: this.status.records })
        return
    }
  }

  /** Another tab asked for the band. */
  private async answer(message: Extract<Message, { kind: 'ask' }>): Promise<void> {
    if (!this.holding) return
    const reply = this.hooks.asked()
    if (reply.busy) {
      this.post({ kind: 'busy', from: this.tabId, to: message.from, id: message.id, records: reply.records })
      return
    }
    // asked() may already have started the release (the hand-over's own state change does);
    // either way "released" is posted only once the lock is free.
    await this.release()
    this.other = { tab: message.from, downloading: false, records: 0 }
    this.post({ kind: 'released', from: this.tabId, to: message.from, id: message.id })
    this.hooks.changed()
  }
}
