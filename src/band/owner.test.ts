import { describe, expect, it, vi } from 'vitest'
import { BandOwnership, OWNER_LOCK, randomTabId } from './owner'
import type { LockManagerLike, OwnershipHooks } from './owner'
import { ChannelHub, FakeTab, LockHub, tabEnv } from './tabkit'

interface Recorded {
  hooks: OwnershipHooks
  lost: string[]
  notes: string[]
  /** What the page answers when asked: busy with this many records, or hands the band over. */
  busy: number | null
  asked: number
}

function hooks(): Recorded {
  const r: Recorded = {
    lost: [],
    notes: [],
    busy: null,
    asked: 0,
    hooks: {
      lost: (why) => r.lost.push(why),
      asked: () => {
        r.asked += 1
        return r.busy === null ? { busy: false } : { busy: true, records: r.busy }
      },
      changed: () => undefined,
      note: (text) => r.notes.push(text),
    },
  }
  return r
}

function world(locks = new LockHub()) {
  const channels = new ChannelHub()
  const tab = (id: string) => {
    const page = new FakeTab(id)
    const recorded = hooks()
    const owner = new BandOwnership({ ...tabEnv(page, locks, channels), tabId: id }, recorded.hooks)
    owner.hello()
    return { page, owner, recorded }
  }
  return { locks, channels, tab }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

describe('BandOwnership', () => {
  it('makes short random tab ids', () => {
    expect(randomTabId()).toMatch(/^[0-9a-z]{4}$/)
    expect(new Set(Array.from({ length: 50 }, randomTabId)).size).toBeGreaterThan(40)
  })

  it('takes a free band at once and lets go of it', async () => {
    const w = world()
    const a = w.tab('aaaa')
    expect(a.owner.mode).toBe('locks')
    expect(a.owner.isOwner()).toBe(false)
    expect(await a.owner.acquire()).toEqual({ ok: true, how: 'free' })
    expect(a.owner.isOwner()).toBe(true)
    expect(a.owner.owner()).toBe('this-tab')
    expect(w.locks.holderId).toBe('aaaa')
    expect(await a.owner.acquire()).toEqual({ ok: true, how: 'already' })
    await a.owner.release()
    expect(a.owner.isOwner()).toBe(false)
    expect(w.locks.holderId).toBeNull()
  })

  it('lets only one of two tabs that ask at the same moment have the band', async () => {
    const w = world()
    const a = w.tab('aaaa')
    const b = w.tab('bbbb')
    // Neither is downloading: the holder hands the band over to the one that asked.
    const [ra, rb] = await Promise.all([a.owner.acquire(), b.owner.acquire()])
    expect([ra.ok, rb.ok]).toContain(true)
    expect([a.owner.isOwner(), b.owner.isOwner()].filter(Boolean)).toHaveLength(1)
    expect(w.locks.holderId).toBe(a.owner.isOwner() ? 'aaaa' : 'bbbb')
  })

  it('hands the band over when asked, unless it is downloading', async () => {
    const w = world()
    const a = w.tab('aaaa')
    const b = w.tab('bbbb')
    await a.owner.acquire()
    await settle()
    expect(b.owner.owner()).toBe('other-tab')

    a.recorded.busy = 120
    a.owner.announce(true, 120)
    await settle()
    expect(b.owner.otherTab()).toEqual({ tab: 'aaaa', downloading: true, records: 120 })
    expect(await b.owner.acquire()).toEqual({ ok: false, why: 'busy', records: 120 })
    expect(a.owner.isOwner()).toBe(true)

    a.recorded.busy = null
    expect(await b.owner.acquire()).toEqual({ ok: true, how: 'handed-over' })
    expect(a.owner.isOwner()).toBe(false)
    expect(b.owner.isOwner()).toBe(true)
    // Handing over is not losing: the page itself let go, so nothing is reported as lost.
    expect(a.recorded.lost).toEqual([])
    await settle()
    expect(a.owner.owner()).toBe('other-tab')
  })

  it('says "released" only once its lock is free, so the tab that asked gets the band from a lock manager that frees locks late', async () => {
    // A lock manager in another process: a released lock is free a few milliseconds later.
    const w = world(new LockHub({ releaseDelayMs: 15 }))
    const pageA = new FakeTab('aaaa')
    const ra = hooks()
    // As the controller does: handing over changes the page's state, which starts a release at once.
    ra.hooks.asked = () => {
      ra.asked += 1
      void a.release()
      return { busy: false }
    }
    // Who the lock table lists as the holder at the moment A says "released".
    const holderWhenReleased: (string | null)[] = []
    const a: BandOwnership = new BandOwnership(
      {
        ...tabEnv(pageA, w.locks, w.channels),
        tabId: 'aaaa',
        openChannel: () => {
          const channel = w.channels.open(pageA)
          return {
            ...channel,
            post: (message) => {
              if ((message as { kind?: string }).kind === 'released') holderWhenReleased.push(w.locks.holderId)
              channel.post(message)
            },
          }
        },
      },
      ra.hooks,
    )
    a.hello()
    const b = w.tab('bbbb')
    expect(await a.acquire()).toEqual({ ok: true, how: 'free' })
    await settle()
    expect(await b.owner.acquire()).toEqual({ ok: true, how: 'handed-over' })
    expect(ra.asked).toBe(1)
    expect(holderWhenReleased).toEqual([null])
    expect(a.isOwner()).toBe(false)
    expect(b.owner.isOwner()).toBe(true)
    expect(w.locks.holderId).toBe('bbbb')
    expect(ra.lost).toEqual([])
  })

  it('asks for the band again only once its own release has finished', async () => {
    const w = world(new LockHub({ releaseDelayMs: 15 }))
    const a = w.tab('aaaa')
    expect(await a.owner.acquire()).toEqual({ ok: true, how: 'free' })
    // Let go, and take it back at once (Disconnect, then Reconnect): the lock is still on its way out.
    void a.owner.release()
    expect(await a.owner.acquire()).toEqual({ ok: true, how: 'free' })
    expect(a.recorded.notes.filter((n) => n.includes('did not answer'))).toEqual([])
    expect(w.locks.holderId).toBe('aaaa')
  })

  it('takes the band from a holder that does not answer, but only while visible', async () => {
    const w = world()
    const a = w.tab('aaaa')
    const b = w.tab('bbbb')
    await a.owner.acquire()
    // An iPhone suspends a background tab: it cannot answer.
    a.page.suspend()
    b.page.visible = false
    expect(await b.owner.acquire()).toEqual({ ok: false, why: 'in-use' })
    expect(a.owner.isOwner()).toBe(true)
    b.page.visible = true
    expect(await b.owner.acquire()).toEqual({ ok: true, how: 'taken' })
    expect(b.recorded.notes.some((n) => n.includes('did not answer within 0.1 s'))).toBe(true)
    expect(w.locks.holderId).toBe('bbbb')
    // The suspended tab still thinks it has the band, until it runs again.
    expect(a.owner.isOwner()).toBe(true)
    // It was downloading: the questions that waited are answered "busy" first, then it hears the band was taken.
    a.recorded.busy = 10
    a.page.resume()
    await settle()
    expect(a.owner.isOwner()).toBe(false)
    expect(a.recorded.lost).toHaveLength(1)
    expect(a.recorded.notes.some((n) => n.includes('this tab stops and sends the band nothing more'))).toBe(true)
    expect(w.locks.holderId).toBe('bbbb')
  })

  it('a resumed tab that was not downloading answers a question that waited by letting go, which leaves the new owner alone', async () => {
    const w = world()
    const a = w.tab('aaaa')
    const b = w.tab('bbbb')
    await a.owner.acquire()
    a.page.suspend()
    expect(await b.owner.acquire()).toEqual({ ok: true, how: 'taken' })
    a.page.resume()
    await settle()
    expect(a.owner.isOwner()).toBe(false)
    expect(a.recorded.asked + a.recorded.lost.length).toBeGreaterThan(0)
    expect(w.locks.holderId).toBe('bbbb')
    expect(b.owner.isOwner()).toBe(true)
  })

  it('asks the lock manager before a write after being hidden, so an old timer cannot write for a tab that lost the band', async () => {
    const w = world()
    const a = w.tab('aaaa')
    const b = w.tab('bbbb')
    await a.owner.acquire()
    expect(a.owner.confirm()).toBe(true)
    a.owner.pageHidden()
    a.page.visible = false
    a.page.suspend()
    await b.owner.acquire({ take: true })
    // The page runs again: its timers before the news that the lock is gone.
    const check = a.owner.confirm()
    expect(check).toBeInstanceOf(Promise)
    expect(await check).toBe(false)
    expect(a.recorded.lost).toHaveLength(1)
    a.page.resume()
    await settle()
    // Reported once.
    expect(a.recorded.lost).toHaveLength(1)
  })

  it('"use the band here" takes it even from a tab that is downloading', async () => {
    const w = world()
    const a = w.tab('aaaa')
    const b = w.tab('bbbb')
    a.recorded.busy = 40
    await a.owner.acquire()
    expect(await b.owner.acquire({ take: true })).toEqual({ ok: true, how: 'taken' })
    await settle()
    expect(a.owner.isOwner()).toBe(false)
    expect(a.recorded.lost).toHaveLength(1)
    expect(a.recorded.asked).toBe(0)
  })

  it('forgets a holder that went away without saying so', async () => {
    const w = world()
    const a = w.tab('aaaa')
    const b = w.tab('bbbb')
    await a.owner.acquire()
    await settle()
    expect(b.owner.owner()).toBe('other-tab')
    // The tab is closed: its lock goes with it, and no message is sent.
    await a.owner.release()
    b.owner.pageVisible()
    await settle()
    expect(b.owner.owner()).toBe('none')
  })

  it('falls back to announcing on the channel without Web Locks, and lets every page use the band with neither', async () => {
    const channels = new ChannelHub()
    const pa = new FakeTab('aaaa')
    const pb = new FakeTab('bbbb')
    const ra = hooks()
    const rb = hooks()
    const a = new BandOwnership({ locks: null, openChannel: () => channels.open(pa), visible: () => true, tabId: 'aaaa', answerWaitMs: 60 }, ra.hooks)
    const b = new BandOwnership({ locks: null, openChannel: () => channels.open(pb), visible: () => true, tabId: 'bbbb', answerWaitMs: 60 }, rb.hooks)
    a.hello()
    b.hello()
    expect(a.mode).toBe('channel')
    expect(await a.acquire()).toEqual({ ok: true, how: 'free' })
    await settle()
    // The holder is asked first and lets go; then the newest claim wins.
    expect(await b.acquire()).toEqual({ ok: true, how: 'free' })
    expect(ra.asked).toBe(1)
    await settle()
    expect(a.isOwner()).toBe(false)
    expect(b.isOwner()).toBe(true)

    const none = new BandOwnership(null, hooks().hooks)
    expect(none.mode).toBe('none')
    expect(none.isOwner()).toBe(true)
    expect(await none.acquire()).toEqual({ ok: true, how: 'unguarded' })
  })

  it('never lets a lock manager that does not answer a query hold up the band', async () => {
    vi.useFakeTimers()
    try {
      let visible = true
      const locks: LockManagerLike = {
        request: async (_name, _options, callback) => callback({}),
        query: () => new Promise(() => undefined),
      }
      const owner = new BandOwnership({ locks, openChannel: null, visible: () => visible, tabId: 'aaaa' }, hooks().hooks)
      owner.hello()
      // The lock is granted at once; which client holds it is learnt in the background.
      expect(await owner.acquire()).toEqual({ ok: true, how: 'free' })
      expect(owner.confirm()).toBe(true)
      // After the page was hidden the next write asks the lock manager first, but waits only so long.
      visible = false
      owner.pageHidden()
      visible = true
      const confirmed = owner.confirm()
      expect(confirmed).toBeInstanceOf(Promise)
      let answer: boolean | null = null
      void (confirmed as Promise<boolean>).then((value) => {
        answer = value
      })
      await vi.advanceTimersByTimeAsync(999)
      expect(answer).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(answer).toBe(true)
      expect(owner.isOwner()).toBe(true)
      // No evidence either way: the band stays with this page, and the next write does not wait.
      expect(owner.confirm()).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks the lock manager once for writes that wait for its answer together (D4)', async () => {
    vi.useFakeTimers()
    try {
      let queries = 0
      let visible = true
      const locks: LockManagerLike = {
        request: async (_name, _options, callback) => callback({}),
        query: () => {
          queries += 1
          return new Promise(() => undefined)
        },
      }
      const owner = new BandOwnership({ locks, openChannel: null, visible: () => visible, tabId: 'aaaa' }, hooks().hooks)
      owner.hello()
      expect(await owner.acquire()).toEqual({ ok: true, how: 'free' })
      const before = queries
      visible = false
      owner.pageHidden()
      const first = owner.confirm()
      const second = owner.confirm()
      expect(first).toBeInstanceOf(Promise)
      expect(second).toBe(first)
      expect(queries - before).toBe(1)
      // A lock manager that does not answer delays both writes once, by at most a second.
      await vi.advanceTimersByTimeAsync(1000)
      expect(await first).toBe(true)
      // The next write of a page that is still hidden asks again.
      const third = owner.confirm()
      expect(third).not.toBe(first)
      expect(queries - before).toBe(2)
      await vi.advanceTimersByTimeAsync(1000)
      expect(await third).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores messages that are not its own kind', async () => {
    const w = world()
    const a = w.tab('aaaa')
    await a.owner.acquire()
    const stranger = w.channels.open(new FakeTab('zzzz'))
    stranger.post({ app: 'something-else', kind: 'taken', from: 'zzzz', at: Date.now() + 1000 })
    stranger.post({ app: OWNER_LOCK, kind: 'taken', from: 'x'.repeat(100), at: Date.now() + 1000 })
    stranger.post('taken')
    await settle()
    expect(a.owner.isOwner()).toBe(true)
  })
})
