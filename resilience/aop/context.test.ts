import { createApplication, type Feature } from '@caffeinejs/application'
import { CaffeineIoC, ErrNoContextStorage } from '@caffeinejs/di'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fakeTimersClock } from '../clock.testkit.js'
import { ErrTimeLimitExceeded } from '../timelimiter/timelimiter.js'
import { Resilient } from './annotations.js'
import { ResilienceContext } from './context.js'
import { Resilience, type ResilienceBuilder } from './feature.js'

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const close of opened.splice(0)) {
    await close()
  }
})

// What a service below the annotated method saw on each attempt.
interface Seen {
  readonly attempt: number | undefined
  readonly signal: AbortSignal | undefined
}

class InventoryHTTP {
  seen: Seen[] = []
  context!: ResilienceContext

  async get(): Promise<string> {
    this.seen.push({ attempt: this.context.attempt, signal: this.context.signal })
    if (this.seen.length < 3) {
      throw new Error('blip')
    }
    return 'ok'
  }
}

class Ledger {
  http!: InventoryHTTP
  seen: Seen[] = []
  context!: ResilienceContext

  @Resilient('ledger')
  async post(): Promise<string> {
    await this.http.get().catch(() => undefined)
    this.seen.push({ attempt: this.context.attempt, signal: this.context.signal })
    return 'posted'
  }
}

class InventoryClient {
  http!: InventoryHTTP
  ledger!: Ledger

  // No signal parameter: the service below reads the attempt's own.
  @Resilient('inventory')
  async stock(): Promise<string> {
    return this.http.get()
  }

  @Resilient('inventory')
  async nested(): Promise<string> {
    return this.ledger.post()
  }
}

class Batch {
  context!: ResilienceContext
  attempts = new Map<string, Array<number | undefined>>()

  // Fails twice per call, after an await, so the retries of two calls interleave.
  @Resilient('inventory')
  async run(id: string): Promise<string> {
    const seen = this.attempts.get(id) ?? []
    seen.push(this.context.attempt)
    this.attempts.set(id, seen)
    await Promise.resolve()
    if (seen.length < 3) {
      throw new Error('blip')
    }
    return id
  }
}

const presets = (r: ResilienceBuilder) =>
  r
    .preset('inventory', p => p.retry({ maxAttempts: 3, backoff: 0 }).timeLimiter({ timeoutDuration: 5 * Second }))
    .preset('ledger', p => p.retry({ maxAttempts: 2, backoff: 0 }))

// Boots an application with decorators off and the three classes wired by hand.
async function boot(feature: Feature) {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(feature)
  app.container.bind(InventoryHTTP, t => t.toSelf())
  app.container.bind(Ledger, t => t.toSelf())
  app.container.bind(InventoryClient, t => t.toSelf())
  opened.push(() => app.close())
  await app.bootstrap()

  const context = app.container.get(ResilienceContext)
  const http = app.container.get(InventoryHTTP)
  const ledger = app.container.get(Ledger)
  const client = app.container.get(InventoryClient)
  Object.assign(http, { context })
  Object.assign(ledger, { http, context })
  Object.assign(client, { http, ledger })
  return { context, http, ledger, client }
}

describe('ResilienceContext', () => {
  // A service several calls below the annotated method must still stop at the attempt's deadline, and can tag it.
  it('gives code below an annotated method the attempt’s number and signal, on every retry', async () => {
    const { http, client } = await boot(Resilience(presets))

    await expect(client.stock()).resolves.toBe('ok')

    expect(http.seen.map(seen => seen.attempt)).toEqual([1, 2, 3])
    const signals = http.seen.map(seen => seen.signal)
    expect(signals.every(signal => signal instanceof AbortSignal && !signal.aborted)).toBe(true)
    expect(new Set(signals).size).toBe(3)
  })

  it('reads the innermost attempt inside nested annotated methods', async () => {
    const { http, ledger, client } = await boot(Resilience(presets))

    await expect(client.nested()).resolves.toBe('posted')

    // The ledger's attempt, numbered on its own, under the inventory's deadline: the ledger has no time limiter and
    // takes no signal, so it must not drop the one its caller runs under.
    expect(ledger.seen).toEqual([{ attempt: 1, signal: expect.any(AbortSignal) }])
    expect(http.seen).toEqual([{ attempt: 1, signal: ledger.seen[0]!.signal }])
  })

  // A deadline set above must still stop the work below, however many annotated methods sit between them.
  it('aborts the work below a nested method at the outer attempt’s deadline', async () => {
    const { context, ledger, client } = await boot(
      Resilience(r =>
        r
          .preset('inventory', p => p.timeLimiter({ timeoutDuration: 50 * Millisecond, clock: fakeTimersClock }))
          .preset('ledger', p => p.retry({ maxAttempts: 1 })),
      ),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let below: AbortSignal | undefined
    ledger.http = {
      get: () => {
        below = context.signal
        return new Promise(() => undefined)
      },
    } as unknown as InventoryHTTP

    const call = client.nested()
    const settled = expect(call).rejects.toThrow(ErrTimeLimitExceeded)
    await vi.advanceTimersByTimeAsync(50)
    await settled

    expect(below?.aborted).toBe(true)
  })

  it('numbers the attempts of overlapping calls of one method apart', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(Resilience(presets))
    app.container.bind(Batch, t => t.toSelf())
    opened.push(() => app.close())
    await app.bootstrap()
    const batch = app.container.get(Batch)
    Object.assign(batch, { context: app.container.get(ResilienceContext) })

    await expect(Promise.all([batch.run('a'), batch.run('b')])).resolves.toEqual(['a', 'b'])

    // A counter shared between the calls would number them interleaved, above 3.
    expect(Object.fromEntries(batch.attempts)).toEqual({ a: [1, 2, 3], b: [1, 2, 3] })
  })

  it('reads undefined outside every attempt', async () => {
    const { context } = await boot(Resilience(presets))

    expect(context.attempt).toBe(undefined)
    expect(context.signal).toBe(undefined)
  })

  // Off Node there is no storage to give it. Reading would always answer undefined, which looks like "not in an
  // attempt": fail instead.
  it('refuses a read when it was given no context storage', () => {
    const context = new ResilienceContext()

    expect(() => context.attempt).toThrow(ErrNoContextStorage)
    expect(() => context.attempt).toThrow('Cannot read ResilienceContext.attempt: no context storage is bound')
    expect(() => context.signal).toThrow('Cannot read ResilienceContext.signal: no context storage is bound')
  })
})
