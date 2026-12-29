import { createApplication, ErrFeatureAlreadyInstalled } from '@caffeinejs/application'
import { CaffeineIoC, type Container, type OnDestroy } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Every } from './decorators.js'
import { Schedule } from './feature.js'
import { RecordingLogger } from './log.testkit.js'
import { type ScheduledRun, Scheduler } from './scheduler.js'

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const close of opened.splice(0)) {
    await close()
  }
})

function newApp(bind: (container: Container) => void, logger?: RecordingLogger) {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger })
    .install(Schedule())
    .shutdown(s => s.drainDelay(0).signals(false))
  bind(app.container)
  opened.push(() => app.close())

  return app
}

function fakeTime(): void {
  // `performance` too: the application measures its shutdown budget with it.
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
    now: Date.UTC(2026, 11, 29, 10, 0),
  })
}

describe('Schedule', () => {
  it('runs no job until the application runs', async () => {
    let runs = 0

    class Jobs {
      @Every('a', Second)
      run(): void {
        runs++
      }
    }

    const app = newApp(container => void container.bind(Jobs, t => t.toSelf()))
    await app.bootstrap()
    fakeTime()
    await vi.advanceTimersByTimeAsync(3 * Second)

    expect(runs).toBe(0)
    expect(app.container.get(Scheduler).jobs.get('a')!.isRunning()).toBe(false)

    await app.run()
    expect(app.container.get(Scheduler).jobs.get('a')!.isRunning()).toBe(true)
    await vi.advanceTimersByTimeAsync(3 * Second)

    expect(runs).toBe(3)
  })

  it('calls the method on the instance of the container, which may inject the scheduler', async () => {
    class Records {
      readonly seen: Jobs[] = []
    }

    class Jobs {
      constructor(
        readonly records: Records,
        readonly scheduler: Scheduler,
      ) {}

      @Every('a', Second)
      run(): void {
        this.records.seen.push(this)
      }
    }

    const app = newApp(container => {
      container.bind(Records, t => t.toSelf())
      container.bind(Jobs, t => t.toSelf([Records, Scheduler]))
    })
    await app.bootstrap()
    fakeTime()
    await app.run()
    await vi.advanceTimersByTimeAsync(Second)

    const jobs = app.container.get(Jobs)
    expect(app.container.get(Records).seen).toHaveLength(1)
    expect(app.container.get(Records).seen[0]).toBe(jobs)
    expect(jobs.scheduler).toBe(app.container.get(Scheduler))
  })

  it('waits for a running job before the components it uses are destroyed', async () => {
    const events: string[] = []
    const held = Promise.withResolvers<void>()

    class Store implements OnDestroy {
      onDestroy(): void {
        events.push('store destroyed')
      }
    }

    class Jobs {
      constructor(readonly store: Store) {}

      @Every('a', Second)
      async run(): Promise<void> {
        await held.promise
        events.push('job ended')
      }
    }

    const app = newApp(container => {
      container.bind(Store, t => t.toSelf())
      container.bind(Jobs, t => t.toSelf([Store]))
    })
    await app.bootstrap()
    fakeTime()
    await app.run()
    await vi.advanceTimersByTimeAsync(Second)

    const closing = app.close()
    await vi.advanceTimersByTimeAsync(5 * Second)
    expect(events).toEqual([])

    held.resolve()
    await closing

    expect(events).toEqual(['job ended', 'store destroyed'])
  })

  it('aborts a running job 2 seconds before the shutdown budget of the application ends', async () => {
    let signal: AbortSignal | undefined

    class Jobs {
      @Every('a', Second)
      run(run: ScheduledRun): Promise<void> {
        signal = run.signal
        return new Promise(resolve => run.signal.addEventListener('abort', () => resolve()))
      }
    }

    const app = newApp(container => void container.bind(Jobs, t => t.toSelf()))
    app.shutdown(s => s.shutdownTimeout(10 * Second))
    await app.bootstrap()
    fakeTime()
    await app.run()
    await vi.advanceTimersByTimeAsync(Second)

    const closing = app.close()
    await vi.advanceTimersByTimeAsync(8 * Second - 1)
    expect(signal!.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await closing

    expect(signal!.aborted).toBe(true)
  })

  it('logs a failure through the logger of the application, under the name schedule', async () => {
    const err = new Error('boom')
    const log = new RecordingLogger()

    class Jobs {
      @Every('a', Second)
      run(): void {
        throw err
      }
    }

    const app = newApp(container => void container.bind(Jobs, t => t.toSelf()), log)
    await app.bootstrap()
    fakeTime()
    await app.run()
    await vi.advanceTimersByTimeAsync(Second)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(err)
    expect(log.at('error')[0]!.bindings.name).toBe('schedule')
  })

  it('refuses to be installed twice', () => {
    expect(() => createApplication().install(Schedule()).install(Schedule())).toThrow(ErrFeatureAlreadyInstalled)
  })
})
