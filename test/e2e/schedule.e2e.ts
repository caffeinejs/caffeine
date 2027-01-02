import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { CaffeineIoC, Profile, token } from '@caffeinejs/di'
import { DistLock, DistributedLock } from '@caffeinejs/distlock'
import { MemoryLockBackend } from '@caffeinejs/distlock/backend/memory'
import { Controller, createWebApplication, Delete, Get, Post } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import {
  Cron,
  Every,
  JobErrorHandler,
  type RunContext,
  Schedule,
  ScheduledJobs,
  Scheduler,
  type TriggerResult,
} from '@caffeinejs/schedule'
import { Day, Minute } from '@caffeinejs/std/duration'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { DrivenClock } from './internal/driven_clock.js'
import { startUpstream, type Upstream } from './internal/upstream.js'

/**
 * The back office of a shop: scheduled jobs that call the shop over real sockets, a pager for their failures, and an
 * operations API. croner runs every job at its own times, on a clock the tests drive, so ten days take seconds. The last
 * suite runs a worker in a process of its own, on the real clock.
 */

const PROFILE = 'e2e-schedule'
const kShop = token<string>('shop origin')
const kPager = token<string>('pager origin')

class ErrShopDown extends Error {
  readonly down = true
}

/** Calls the shop, which records the time the call was made at. */
async function call(shop: string, job: string): Promise<void> {
  const res = await fetch(`${shop}/${job}?at=${new Date().toISOString()}`)
  await res.arrayBuffer()
  if (!res.ok) {
    throw new ErrShopDown()
  }
}

@ScheduledJobs([kShop])
@Profile(PROFILE)
class ShopJobs {
  constructor(private readonly shop: string) {}

  @Every('stock', 5 * Minute)
  stock({ name }: RunContext): Promise<void> {
    return call(this.shop, name)
  }

  @Cron('backup', '30 1 * * *')
  backup({ name }: RunContext): Promise<void> {
    return call(this.shop, name)
  }

  @Cron('report', '0 3 * * *')
  report({ name }: RunContext): Promise<void> {
    return call(this.shop, name)
  }

  @Cron('invoices', '0 6 L * *')
  invoices({ name }: RunContext): Promise<void> {
    return call(this.shop, name)
  }

  @Cron('digest', '0 9 * * MON-FRI')
  digest({ name }: RunContext): Promise<void> {
    return call(this.shop, name)
  }
}
void ShopJobs

@JobErrorHandler(ErrShopDown, [kPager])
@Profile(PROFILE)
class PageOnCall {
  constructor(private readonly pager: string) {}

  async handle(run: RunContext): Promise<void> {
    const res = await fetch(`${this.pager}/${run.name}`, { method: 'POST' })
    await res.arrayBuffer()
  }
}

@Controller('/jobs', [Scheduler, kShop])
@Profile(PROFILE)
class Operations {
  constructor(
    private readonly scheduler: Scheduler,
    private readonly shop: string,
  ) {}

  @Get('/')
  list(): Record<string, string | undefined> {
    return Object.fromEntries([...this.scheduler.jobs].map(([name, job]) => [name, job.nextRun()?.toISOString()]))
  }

  @Post('/reminder')
  remind(): { next: string | undefined } {
    const job = this.scheduler.add('reminder', new Date(Date.now() + 90 * Minute), ({ name }) => call(this.shop, name))

    return { next: job.nextRun()?.toISOString() }
  }

  @Post('/:name/pause', p => [p.param('name')])
  pause(name: string): { paused: boolean } {
    return { paused: this.scheduler.jobs.get(name)!.pause() }
  }

  @Post('/:name/resume', p => [p.param('name')])
  resume(name: string): { resumed: boolean } {
    return { resumed: this.scheduler.jobs.get(name)!.resume() }
  }

  @Post('/:name/run', p => [p.param('name')])
  run(name: string): Promise<TriggerResult> {
    return this.scheduler.trigger(name)
  }

  @Delete('/:name', p => [p.param('name')])
  remove(name: string): { removed: boolean } {
    return { removed: this.scheduler.remove(name) }
  }
}
void Operations

/**
 * The back office, ready to run: the clock is faked between the two, before croner sets its first timer. Those given the
 * same `locks` run each job in one of them.
 */
async function boot(shop: Upstream, pager: Upstream, locks?: MemoryLockBackend) {
  const container = new CaffeineIoC({ profiles: [PROFILE] })
  container.bind(kShop, t => t.toValue(shop.origin))
  container.bind(kPager, t => t.toValue(pager.origin))
  const app = createWebApplication({ container, adapter: node(), logger: false })
    .install(
      Schedule(s => {
        s.timezone('Europe/Lisbon').errorHandlers(PageOnCall)
        if (locks !== undefined) {
          s.lock(DistLock)
        }
      }),
    )
    // Long enough for a new version to reach its next run while this one still waits for a job.
    .shutdown(s =>
      s
        .drainDelay(0)
        .signals(false)
        .terminationGracePeriod(20 * Minute)
        .shutdownTimeout(15 * Minute),
    )
  if (locks !== undefined) {
    app.install(DistributedLock(d => d.backend(locks)))
  }
  await app.bootstrap()

  return app
}

type BackOffice = Awaited<ReturnType<typeof boot>>

interface Scene {
  readonly shop: Upstream
  readonly pager: Upstream
  readonly clock: DrivenClock
  /** Every application the test asked for. None runs yet. */
  readonly apps: readonly BackOffice[]
}

/** Boots `replicas` applications against one shop and one pager, then stops the clock at `start`. */
async function scene(start: string, replicas = 1, locks?: MemoryLockBackend): Promise<Scene> {
  const shop = await startUpstream()
  const pager = await startUpstream()
  const apps: BackOffice[] = []
  onTestFinished(async () => {
    vi.useRealTimers()
    shop.releaseHung()
    await Promise.all(apps.map(app => app.close()))
    await Promise.all([shop.close(), pager.close()])
  })
  for (let i = 0; i < replicas; i++) {
    apps.push(await boot(shop, pager, locks))
  }

  return { shop, pager, clock: new DrivenClock(start), apps }
}

/** Runs an application, and has the clock stop at the runs of its jobs. Resolves to its origin. */
async function run(app: BackOffice, clock: DrivenClock): Promise<string> {
  const { address } = await app.run({ host: '127.0.0.1', port: 0 })
  clock.follow(app.container.get(Scheduler))

  return `http://127.0.0.1:${address.port}`
}

const job = (app: BackOffice, name: string) => app.container.get(Scheduler).jobs.get(name)!

/** When `name` called the shop, in order. */
function runs(shop: Upstream, name: string): string[] {
  return shop.arrivals
    .map(({ path }) => new URL(path, shop.origin))
    .filter(url => url.pathname === `/${name}`)
    .map(url => url.searchParams.get('at')!)
}

/** Times on 1 March 2027, a Monday. Lisbon is on UTC until the 28th. */
const at = (...times: string[]) => times.map(time => `2027-03-01T${time}:00.000Z`)

/** One time for each day from 22 to 31 March 2027. Lisbon is an hour ahead of UTC from the 28th. */
const daily = (time: (day: number) => string) =>
  Array.from({ length: 10 }, (_, i) => `2027-03-${22 + i}T${time(22 + i)}:00.000Z`)

/** What the shop is called for from 22 to 31 March 2027, when each job runs once each time it is due. */
function expectTenDaysOfRuns(shop: Upstream): void {
  const start = Date.UTC(2027, 2, 22)
  expect(runs(shop, 'stock')).toEqual(
    Array.from({ length: (10 * Day) / (5 * Minute) }, (_, i) => new Date(start + (i + 1) * 5 * Minute).toISOString()),
  )
  expect(runs(shop, 'report')).toEqual(daily(day => (day < 28 ? '03:00' : '02:00')))
  // 28 March has no 01:30 in Lisbon: the job runs once, when the clocks jump to 02:00.
  expect(runs(shop, 'backup')).toEqual(daily(day => (day < 28 ? '01:30' : day === 28 ? '01:00' : '00:30')))
  expect(runs(shop, 'invoices')).toEqual(['2027-03-31T05:00:00.000Z'])
  expect(runs(shop, 'digest')).toEqual(
    daily(day => (day < 28 ? '09:00' : '08:00')).filter(time => ![0, 6].includes(new Date(time).getUTCDay())),
  )
}

beforeAll(async () => {
  // undici builds its clock on the first fetch of the file: one built on a faked setTimeout never ticks again.
  const upstream = await startUpstream()
  await (await fetch(upstream.origin)).arrayBuffer()
  await upstream.close()
})

describe('the back office over time', () => {
  it('runs every job at its times to the end of the month, across a change of the clocks', async () => {
    const { shop, pager, clock, apps } = await scene('2027-03-22T00:00:00Z')
    await run(apps[0]!, clock)

    await clock.advance(10 * Day)

    expectTenDaysOfRuns(shop)
    expect(pager.arrivals).toEqual([])
  })

  it('keeps running a job through an outage, and pages once for each failure', async () => {
    const { shop, pager, clock, apps } = await scene('2027-03-01T10:02:00Z')
    await run(apps[0]!, clock)

    shop.setDefault({ status: 503 })
    await clock.advance(3 * Minute)
    expect(pager.arrivals.map(({ path }) => path)).toEqual(['/stock'])
    for (const pages of [2, 3, 4]) {
      await clock.advance(5 * Minute)
      expect(pager.arrivals).toHaveLength(pages)
    }
    expect(runs(shop, 'stock')).toEqual(at('10:05', '10:10', '10:15', '10:20'))

    shop.setDefault({ status: 200 })
    await clock.advance(10 * Minute)

    expect(runs(shop, 'stock').slice(4)).toEqual(at('10:25', '10:30'))
    expect(pager.arrivals).toHaveLength(4)
  })

  it('does not pile calls on a shop that stopped answering', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z')
    await run(apps[0]!, clock)

    shop.script('hang')
    await clock.advance(15 * Minute, { holding: [job(apps[0]!, 'stock')] })
    await shop.arrived(1)
    shop.releaseHung()
    await clock.advance(3 * Minute)

    expect(runs(shop, 'stock')).toEqual(at('10:05', '10:20'))
  })
})

describe('operations over HTTP', () => {
  async function send(method: string, url: string): Promise<unknown> {
    const res = await fetch(url, { method })
    expect(res.status).toBe(200)

    return res.json()
  }

  it('lists when each job runs next', async () => {
    const { clock, apps } = await scene('2027-03-01T10:02:00Z')
    const origin = await run(apps[0]!, clock)

    expect(await send('GET', `${origin}/jobs`)).toEqual({
      stock: '2027-03-01T10:05:00.000Z',
      backup: '2027-03-02T01:30:00.000Z',
      report: '2027-03-02T03:00:00.000Z',
      invoices: '2027-03-31T05:00:00.000Z',
      digest: '2027-03-02T09:00:00.000Z',
    })
  })

  it('pauses a job until it is resumed', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z')
    const origin = await run(apps[0]!, clock)

    expect(await send('POST', `${origin}/jobs/stock/pause`)).toEqual({ paused: true })
    await clock.advance(10 * Minute)
    expect(runs(shop, 'stock')).toEqual([])

    expect(await send('POST', `${origin}/jobs/stock/resume`)).toEqual({ resumed: true })
    await clock.advance(5 * Minute)
    expect(runs(shop, 'stock')).toEqual(at('10:15'))
  })

  it('runs a job on demand, and not twice at once', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z')
    const origin = await run(apps[0]!, clock)

    shop.script('hang')
    const first = send('POST', `${origin}/jobs/stock/run`)
    await shop.arrived(1)
    expect(await send('POST', `${origin}/jobs/stock/run`)).toEqual({ executed: false })

    shop.releaseHung()
    expect(await first).toEqual({ executed: true })
    expect(runs(shop, 'stock')).toEqual(at('10:02'))
  })

  it('sends a reminder added at run time once', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z')
    const origin = await run(apps[0]!, clock)

    expect(await send('POST', `${origin}/jobs/reminder`)).toEqual({ next: '2027-03-01T11:32:00.000Z' })
    await clock.advance(1 * Day)

    expect(runs(shop, 'reminder')).toEqual(at('11:32'))
  })

  it('never sends a reminder that was removed', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z')
    const origin = await run(apps[0]!, clock)

    await send('POST', `${origin}/jobs/reminder`)
    expect(await send('DELETE', `${origin}/jobs/reminder`)).toEqual({ removed: true })
    await clock.advance(1 * Day)

    expect(runs(shop, 'reminder')).toEqual([])
  })
})

describe('deploys', () => {
  it('runs a job in every replica', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z', 2)
    await run(apps[0]!, clock)
    await run(apps[1]!, clock)

    await clock.advance(5 * Minute)

    expect(runs(shop, 'stock')).toEqual(at('10:05', '10:05'))
    expect(apps.map(app => job(app, 'stock').previousRun()?.toISOString())).toEqual(at('10:05', '10:05'))
  })

  it('lets the old version finish its run while the new one takes over', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z', 2)
    const [old, next] = apps as [BackOffice, BackOffice]
    await run(old, clock)
    const holding = [job(old, 'stock')]

    shop.script('hang')
    await clock.advance(3 * Minute, { holding })
    await shop.arrived(1)

    let closed = false
    const closing = old.close().then(() => {
      closed = true
    })
    await run(next, clock)
    await clock.advance(10 * Minute, { holding })
    expect(closed).toBe(false)

    shop.releaseHung()
    await closing
    await clock.advance(5 * Minute)

    expect(runs(shop, 'stock')).toEqual(at('10:05', '10:10', '10:15', '10:20'))
  })

  it('does not make up for the runs missed while nothing was up', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z', 2)
    await run(apps[0]!, clock)
    await clock.advance(5 * Minute)

    await apps[0]!.close()
    await clock.advance(15 * Minute)
    await run(apps[1]!, clock)
    await clock.advance(5 * Minute)

    expect(runs(shop, 'stock')).toEqual(at('10:05', '10:25'))
  })
})

// The clock jumps from run to run, so a lock cannot be renewed on the way: none of these holds a job across a jump. A
// lock that is still held runs out within a minute, and the jobs are further apart. That it is given back in time is for
// schedule/lock.test.ts and test/schedule_distlock.test.ts.
describe('replicas that share a lock', () => {
  it('run every job once at its times, across a change of the clocks', { timeout: 120_000 }, async () => {
    const { shop, pager, clock, apps } = await scene('2027-03-22T00:00:00Z', 3, new MemoryLockBackend())
    for (const app of apps) {
      await run(app, clock)
    }

    await clock.advance(10 * Day)

    expectTenDaysOfRuns(shop)
    expect(pager.arrivals).toEqual([])
  })

  it('miss no run and repeat none while a deploy replaces them', async () => {
    const { shop, clock, apps } = await scene('2027-03-01T10:02:00Z', 3, new MemoryLockBackend())
    const [first, second, next] = apps as [BackOffice, BackOffice, BackOffice]
    await run(first, clock)
    await run(second, clock)
    await clock.advance(10 * Minute)

    await first.close()
    await clock.advance(5 * Minute)
    await run(next, clock)
    await clock.advance(5 * Minute)
    await second.close()
    await clock.advance(10 * Minute)

    expect(runs(shop, 'stock')).toEqual(at('10:05', '10:10', '10:15', '10:20', '10:25', '10:30'))
  })

  it('page once for each failure, and not once for each replica', async () => {
    const { shop, pager, clock, apps } = await scene('2027-03-01T10:02:00Z', 3, new MemoryLockBackend())
    for (const app of apps) {
      await run(app, clock)
    }

    shop.setDefault({ status: 503 })
    await clock.advance(13 * Minute)

    expect(runs(shop, 'stock')).toEqual(at('10:05', '10:10', '10:15'))
    expect(pager.arrivals.map(({ path }) => path)).toEqual(['/stock', '/stock', '/stock'])
  })
})

describe('a worker in a process of its own', () => {
  /** Sends SIGTERM once the job of the worker has started. Resolves to what the worker printed, and how it exited. */
  async function terminate(...args: string[]) {
    const fixture = fileURLToPath(new URL('./_testdata/schedule_worker.ts', import.meta.url))
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, ...args], {
      // Under a test runner an application installs no signal handler.
      env: { ...process.env, NODE_ENV: 'production', VITEST: undefined },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    onTestFinished(() => {
      child.kill('SIGKILL')
    })
    let stdout = ''
    let stderr = ''
    const started = Promise.withResolvers<void>()
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.includes('started\n')) {
        started.resolve()
      }
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    // `close`, not `exit`: the output has been read whole.
    const exited = new Promise<number | null>(resolve => child.once('close', resolve))
    void exited.then(code =>
      started.reject(new Error(`The worker exited with ${code} before its job started: ${stderr}`)),
    )

    await started.promise
    child.kill('SIGTERM')
    const code = await exited

    return { code, printed: stdout.trim().split('\n'), stderr }
  }

  it('lets a running job end on SIGTERM, before what it uses is closed', async () => {
    expect(await terminate()).toEqual({ code: 0, printed: ['started', 'ended', 'storage closed'], stderr: '' })
  })

  it('aborts a job that would outlast the shutdown', async () => {
    expect(await terminate('--endless')).toEqual({
      code: 0,
      printed: ['started', 'aborted', 'storage closed'],
      stderr: '',
    })
  })
})
