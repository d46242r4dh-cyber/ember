/**
 * Fakes of what a browser gives several Ember tabs, so that tests can run two controllers in
 * one process: one Web Lock table shared by every tab, a BroadcastChannel between them, pages
 * whose visibility and show and hide events a test drives (and which can be suspended, as iOS
 * suspends a background tab), and a "real" band: the simulator behind the guarded write queue
 * a Web Bluetooth transport has. Not used by the app.
 */
import { Cmd } from './constants'
import { decodeFrame } from './framing'
import { OWNER_LOCK } from './owner'
import type { ChannelLike, LockManagerLike, LockOptionsLike, OwnershipEnv } from './owner'
import { SimTransport } from './sim'
import type { SimOptions } from './sim'
import { askGuard, mapGattError, notOwnerError, stepName } from './transport'
import type { NotifyHandler, SubscribeOptions, Transport, TransportRole, WriteGuard } from './transport'
import type { PageEnv, PageEvent } from './useBand'

/** One page: visible or hidden, running or suspended. A suspended page receives nothing until it resumes. */
export class FakeTab {
  readonly clientId: string
  visible = true
  suspended = false
  private held: (() => void)[] = []
  private readonly handlers = new Map<PageEvent, Set<(persisted: boolean) => void>>()

  constructor(clientId: string) {
    this.clientId = clientId
  }

  /** Runs `run` as a task on this page: now (in a later turn) or once the page resumes. */
  deliver(run: () => void): void {
    if (this.suspended) this.held.push(run)
    else setTimeout(run, 0)
  }

  suspend(): void {
    this.suspended = true
  }

  resume(): void {
    this.suspended = false
    for (const run of this.held.splice(0)) setTimeout(run, 0)
  }

  readonly page: PageEnv = {
    visible: () => this.visible,
    on: (event, handler) => {
      let set = this.handlers.get(event)
      if (!set) {
        set = new Set()
        this.handlers.set(event, set)
      }
      set.add(handler)
      return () => {
        set.delete(handler)
      }
    },
  }

  private fire(event: PageEvent, persisted = false): void {
    for (const handler of [...(this.handlers.get(event) ?? [])]) handler(persisted)
  }

  hide(): void {
    this.visible = false
    this.fire('hidden')
  }

  show(): void {
    this.visible = true
    this.fire('visible')
  }

  pageHide(persisted = false): void {
    this.fire('pagehide', persisted)
  }

  pageShow(persisted = true): void {
    this.fire('pageshow', persisted)
  }
}

interface Holder {
  tab: FakeTab
  reject: (error: unknown) => void
}

/** The browser's lock manager: one table for every tab. Only what owner.ts uses: ifAvailable, steal and query. */
export class LockHub {
  private holder: Holder | null = null
  /**
   * How long after the holder lets go the lock is free and the holder's request settles. 0: in
   * the same task. A lock manager in another process (a real browser) takes a few milliseconds.
   */
  private readonly releaseDelayMs: number

  constructor(options: { releaseDelayMs?: number } = {}) {
    this.releaseDelayMs = options.releaseDelayMs ?? 0
  }

  /** How many times each tab (by client id) asked who holds the lock. */
  readonly queries = new Map<string, number>()

  /** The client id of the tab holding the lock, or null. */
  get holderId(): string | null {
    return this.holder?.tab.clientId ?? null
  }

  manager(tab: FakeTab): LockManagerLike {
    return {
      request: (name, options, callback) => this.request(tab, name, options, callback),
      query: () => {
        this.queries.set(tab.clientId, (this.queries.get(tab.clientId) ?? 0) + 1)
        return Promise.resolve({ held: this.holder ? [{ name: OWNER_LOCK, clientId: this.holder.tab.clientId }] : [] })
      },
    }
  }

  private request(tab: FakeTab, name: string, options: LockOptionsLike, callback: (lock: unknown) => unknown): Promise<unknown> {
    if (this.holder && !options.steal) {
      // ifAvailable: not granted, and the callback hears so at once.
      return Promise.resolve().then(() => callback(null))
    }
    const previous = this.holder
    if (previous) {
      // The holder's request rejects with an AbortError; a suspended page hears it when it resumes.
      this.holder = null
      previous.tab.deliver(() => previous.reject(new DOMException('The lock was stolen by another request.', 'AbortError')))
    }
    return new Promise<unknown>((resolve, reject) => {
      const holder: Holder = { tab, reject }
      this.holder = holder
      Promise.resolve()
        .then(() => callback({ name, mode: 'exclusive' }))
        .then(
          (value) =>
            this.later(() => {
              if (this.holder === holder) this.holder = null
              resolve(value)
            }),
          (error: unknown) =>
            this.later(() => {
              if (this.holder === holder) this.holder = null
              reject(error)
            }),
        )
    })
  }

  private later(run: () => void): void {
    if (this.releaseDelayMs > 0) setTimeout(run, this.releaseDelayMs)
    else run()
  }
}

interface Member {
  tab: FakeTab
  handlers: ((message: unknown) => void)[]
  closed: boolean
}

/** BroadcastChannel "ember-band" between the tabs: every message reaches every other open channel, as a copy, in a later task. */
export class ChannelHub {
  private readonly members = new Set<Member>()
  /** Every message posted, oldest first, for assertions. */
  readonly posted: unknown[] = []

  open(tab: FakeTab): ChannelLike {
    const member: Member = { tab, handlers: [], closed: false }
    this.members.add(member)
    return {
      post: (message) => {
        const copy = structuredClone(message)
        this.posted.push(copy)
        for (const other of this.members) {
          if (other === member || other.closed) continue
          other.tab.deliver(() => {
            if (other.closed) return
            for (const handler of other.handlers) handler(structuredClone(copy))
          })
        }
      },
      listen: (handler) => {
        member.handlers.push(handler)
      },
      close: () => {
        member.closed = true
        this.members.delete(member)
      },
    }
  }
}

/** The ownership environment of one fake tab. */
export function tabEnv(tab: FakeTab, locks: LockHub, channels: ChannelHub, answerWaitMs = 60): OwnershipEnv {
  return { locks: locks.manager(tab), openChannel: () => channels.open(tab), visible: () => tab.visible, answerWaitMs }
}

/**
 * A real band as the controller sees one (generation whoop5, its own id): the simulator behind
 * a write queue with the write guard, like WebBluetoothTransport. Writes can be held at the gate
 * (an acknowledgement waiting behind another Bluetooth step) and failures can be injected.
 */
export class FakeRealBand implements Transport {
  readonly sim: SimTransport
  readonly id: string
  readonly name: string
  readonly generation = 'whoop5' as const
  /** Number of times connect() was called. */
  connects = 0
  disconnects = 0
  /** Thrown, mapped as the real transport maps it, by the next connect(). */
  failConnect: unknown = null
  /** Thrown, mapped as the real transport maps it, by the next write instead of writing. */
  failNextWrite: unknown = null
  /** How many writes in a row failNextWrite fails before it clears itself. */
  failWrites = 1
  /** When true, connect() waits until finishConnect() (a link that takes seconds to open). */
  slowConnect = false
  private connectWaiters: (() => void)[] = []
  /** When set, writes for which it returns true wait at the gate until open() is called. */
  holdWhen: ((cmd: number) => boolean) | null = null
  /** Commands that waited at the gate. */
  readonly heldCmds: number[] = []
  /** Commands refused by the write guard as they left the queue. */
  readonly refusedCmds: number[] = []
  private guard: WriteGuard | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private gate: Promise<void> | null = null
  private openGate: () => void = () => undefined

  constructor(options: SimOptions & { id?: string; name?: string } = {}) {
    this.sim = new SimTransport(options)
    this.id = options.id ?? 'band-1'
    this.name = options.name ?? 'WHOOP 5AG0000001'
  }

  get wire() {
    return this.sim.wire
  }

  get connected(): boolean {
    return this.sim.connected
  }

  /** Commands that reached the band, oldest first. */
  get commands(): number[] {
    return this.sim.writes.map((w) => w.cmd)
  }

  setWriteGuard(guard: WriteGuard | null): void {
    this.guard = guard
  }

  async connect(): Promise<void> {
    this.connects += 1
    const failure = this.failConnect
    if (failure) {
      this.failConnect = null
      throw mapGattError(failure, 'connecting to the band')
    }
    if (this.slowConnect) await new Promise<void>((resolve) => this.connectWaiters.push(resolve))
    await this.sim.connect()
  }

  /** Lets every connect() waiting because of slowConnect open its link. */
  finishConnect(): void {
    this.slowConnect = false
    for (const resolve of this.connectWaiters.splice(0)) resolve()
  }

  async disconnect(): Promise<void> {
    this.disconnects += 1
    await this.sim.disconnect()
  }

  roles(): TransportRole[] {
    return this.sim.roles()
  }

  /** Lets every write waiting at the gate go on (each meets the write guard first). */
  open(): void {
    this.holdWhen = null
    const release = this.openGate
    this.gate = null
    release()
  }

  write(role: TransportRole, bytes: Uint8Array, withResponse: boolean): Promise<void> {
    const decoded = decodeFrame('whoop5', bytes)
    const cmd = decoded.ok ? decoded.frame.cmd : -1
    if (this.holdWhen?.(cmd)) {
      this.heldCmds.push(cmd)
      this.gate ??= new Promise<void>((resolve) => {
        this.openGate = resolve
      })
    }
    const gate = this.gate
    const run = async (): Promise<void> => {
      if (gate) await gate
      // As WebBluetoothTransport: checked as the write leaves the queue.
      const allowed = askGuard(this.guard)
      if (allowed === false || (allowed !== true && !(await allowed))) {
        this.refusedCmds.push(cmd)
        throw notOwnerError(stepName('write', role))
      }
      const failure = this.failNextWrite
      if (failure) {
        this.failWrites -= 1
        if (this.failWrites <= 0) {
          this.failNextWrite = null
          this.failWrites = 1
        }
        throw mapGattError(failure, stepName('write', role))
      }
      await this.sim.write(role, bytes, withResponse)
    }
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => undefined)
    return next
  }

  subscribe(role: TransportRole, handler: NotifyHandler, options?: SubscribeOptions): Promise<void> {
    return this.sim.subscribe(role, handler, options)
  }

  read(role: TransportRole): Promise<Uint8Array | null> {
    return this.sim.read(role)
  }

  onDisconnect(handler: () => void): () => void {
    return this.sim.onDisconnect(handler)
  }
}

/** True for an acknowledgement of a history batch. */
export function isAck(cmd: number): boolean {
  return cmd === Cmd.HISTORICAL_DATA_RESULT
}
