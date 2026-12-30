import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { CaffeineIoC, token } from '@caffeinejs/di'
import { Hour, Millisecond, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../../application.js'
import { Controller, Get, Use } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import type { HTTPPlugin } from '../../plugin.js'
import { Keys } from '../../symbols.js'
import { ErrConfiguration, ErrPluginTimeout } from '../error/common.js'
import { Router } from '../routing/programmatic/programmatic.js'

const LIMIT: Duration = 10 * Second

let app: { close(): Promise<void> } | undefined
const releases: Array<() => void> = []

afterEach(async () => {
  for (const release of releases.splice(0)) {
    release()
  }
  // A test that failed mid-way can leave start-up waiting on a fake timer, which the close below would join.
  if (vi.isFakeTimers()) {
    await vi.runAllTimersAsync()
  }
  vi.useRealTimers()

  await app?.close().catch(() => undefined)
  app = undefined
})

/** An application of its own container, so it serves no controller another test declared. */
function newApp(container = new CaffeineIoC({ decorators: false })) {
  const created = createWebApplication({ adapter: adapter(), container }).logger(l => l.disable())
  app = created
  return created
}

/** What never finishes until released: `started` resolves once `wait` is called. */
function hanging() {
  const started = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  releases.push(() => held.resolve())

  return {
    started: started.promise,
    release: () => held.resolve(),
    async wait(): Promise<void> {
      started.resolve()
      await held.promise
    },
  }
}

function fakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
}

/** What `promise` has come to so far, without waiting for it. */
function watch(promise: Promise<unknown>) {
  const seen = { settled: false, error: undefined as unknown }
  promise.then(
    () => {
      seen.settled = true
    },
    (err: unknown) => {
      seen.settled = true
      seen.error = err
    },
  )
  return seen
}

/** Moves the fake clock, then lets what that settled be seen. */
async function advance(time: Duration): Promise<void> {
  await vi.advanceTimersByTimeAsync(time)
  await new Promise(resolve => setImmediate(resolve))
}

/** Expects start-up to be pending until `limit` and to fail at it, and returns what it failed with. */
async function timeoutOf(booting: Promise<unknown>, started: Promise<void>, limit = LIMIT): Promise<Error> {
  const seen = watch(booting)
  await started

  await advance(limit - 1)
  expect(seen.settled).toBe(false)

  await advance(1)
  expect(seen.settled).toBe(true)
  expect(seen.error).toBeInstanceOf(ErrPluginTimeout)
  expect((seen.error as ErrPluginTimeout).code).toBe('ERR_PLUGIN_TIMEOUT')
  return seen.error as Error
}

describe('pluginTimeout', () => {
  // Start-up waits in several places, and any one left without a limit hangs it forever.
  it.each<[string, (wait: () => Promise<void>) => { bootstrap(): Promise<unknown> }]>([
    ['a plugin of the application', wait => newApp().use(wait)],
    [
      'a plugin used through server.use(...)',
      wait =>
        newApp().use(({ server }) => {
          server.use(wait)
        }),
    ],
    ['a plugin of a router', wait => newApp().mount(new Router('/r').use(wait).get('/', () => 'r'))],
    [
      'a plugin of a controller',
      wait => {
        @Use(wait)
        @Controller('/slow')
        class Slow {
          @Get('/')
          get(): string {
            return 'slow'
          }
        }
        const container = new CaffeineIoC({ decorators: false })
        container.bind(Slow, t => t.toSelf().labels(Keys.CONTROLLER))
        return newApp(container)
      },
    ],
    ['an onReady hook of the application', wait => newApp().onReady(wait)],
    [
      "an onReady hook a router's plugin added",
      wait =>
        newApp().mount(
          new Router('/r')
            .use(({ server }) => {
              server.onReady(wait)
            })
            .get('/', () => 'r'),
        ),
    ],
  ])('fails start-up when %s outlasts the limit', async (_what, build) => {
    const stuck = hanging()
    const built = build(() => stuck.wait())
    fakeClock()

    await timeoutOf(built.bootstrap(), stuck.started)
  })

  // Text is asserted because naming the culprit is the behavior.
  it.each<[string, (wait: () => Promise<void>) => { bootstrap(): Promise<unknown> }]>([
    [
      'plugin "openDatabase"',
      wait =>
        newApp().use(async function openDatabase() {
          await wait()
        }),
    ],
    [
      'plugin "audit"',
      wait => {
        const kAudit = token<HTTPPlugin>('audit')
        const container = new CaffeineIoC({ decorators: false })
        container.bind(kAudit, t => t.toValue(() => wait()))
        return newApp(container).use(kAudit)
      },
    ],
    [
      'onReady hook "warmCache"',
      wait =>
        newApp().onReady(async function warmCache() {
          await wait()
        }),
    ],
    [
      'onReady hook with no name on listener "admin"',
      wait => newApp().listener('admin', l => l.onReady(async () => await wait())),
    ],
  ])('names what outlasted the limit: %s', async (name, build) => {
    const stuck = hanging()
    const built = build(() => stuck.wait())
    fakeClock()

    const err = await timeoutOf(built.bootstrap(), stuck.started)

    expect(err.message.split('\n')[0]).toContain(name)
  })

  // The limit is for each one: a start-up of many slow steps is not a stuck one.
  it('gives each plugin and each onReady hook the whole limit', async () => {
    const wait = () => new Promise<void>(resolve => setTimeout(resolve, 6 * Second))
    const built = newApp()
      .use(async () => await wait())
      .use(async ({ server }) => {
        await wait()
        server.use(async () => await wait())
      })
      .onReady(async () => await wait())
      .onReady(async () => await wait())
    fakeClock()

    const seen = watch(built.bootstrap())

    await advance(30 * Second - 1)
    expect(seen.settled).toBe(false)

    await advance(1)
    expect(seen).toEqual({ settled: true, error: undefined })
  })

  it('waits with no limit under pluginTimeout: 0', async () => {
    const plugin = hanging()
    const hook = hanging()
    const built = newApp()
      .server(() => ({ pluginTimeout: 0 }))
      .use(() => plugin.wait())
      .onReady(() => hook.wait())
    fakeClock()

    const seen = watch(built.bootstrap())

    await plugin.started
    await advance(Hour)
    expect(seen.settled).toBe(false)
    plugin.release()

    await hook.started
    await advance(Hour)
    expect(seen.settled).toBe(false)
    hook.release()

    await advance(0)
    expect(seen).toEqual({ settled: true, error: undefined })
  })

  // A listener takes none of the application's settings, this one included.
  it.each(['use', 'onReady'] as const)(
    "holds what a listener's %s(...) added to the listener's own limit",
    async method => {
      const stuck = hanging()
      const built = newApp()
        .server(() => ({ pluginTimeout: 0 }))
        .listener('admin', l => l.server(() => ({ pluginTimeout: 5 * Second }))[method](() => stuck.wait()))
      fakeClock()

      await timeoutOf(built.bootstrap(), stuck.started, 5 * Second)
    },
  )

  // Compiling schemas or parsing a file takes time too, before a plugin first waits for anything.
  it.each(['use', 'onReady'] as const)('counts what %s(...) runs before its first await', async method => {
    const stuck = hanging()
    const built = newApp()[method](async () => {
      vi.advanceTimersByTime(6 * Second)
      await stuck.wait()
    })
    fakeClock()

    await timeoutOf(built.bootstrap(), stuck.started, 4 * Second)
  })

  // Blocked past the limit, the process fires no timer in time: what finished meanwhile must not save the start-up.
  it.each(['use', 'onReady'] as const)(
    'fails when what %s(...) runs before its first await takes the whole limit',
    async method => {
      const built = newApp()[method](async () => {
        const opening = new Promise<void>(resolve => setTimeout(resolve, 8 * Second))
        vi.advanceTimersByTime(11 * Second)
        await opening
      })
      fakeClock()

      await expect(built.bootstrap()).rejects.toBeInstanceOf(ErrPluginTimeout)
    },
  )

  // A timer takes whole milliseconds, and one cut short would fail a plugin still within its limit.
  it('rounds a fraction of a millisecond up', async () => {
    const stuck = hanging()
    const built = newApp()
      .server(() => ({ pluginTimeout: 1.5 * Millisecond }))
      .use(() => stuck.wait())
    fakeClock()

    await timeoutOf(built.bootstrap(), stuck.started, 2 * Millisecond)
  })

  // A timer left running would hold the process until the limit passed.
  it('leaves no timer behind once start-up is done', async () => {
    const built = newApp()
      .use(async () => {})
      .onReady(async () => {})
    fakeClock()

    await built.bootstrap()

    expect(vi.getTimerCount()).toBe(0)
  })

  // Workers throws on a timer at module scope, where an application may well be booted.
  it('boots synchronous plugins and hooks where a timer cannot be set', async () => {
    const built = createWebApplication({ container: new CaffeineIoC({ decorators: false }) })
      .logger(l => l.disable())
      .use(({ server }) => {
        server.mount(new Router('/ping').get('/', () => 'pong'))
      })
      .onReady(() => {})
    app = built
    const refused = vi.fn(() => {
      throw new Error('timers are not allowed here')
    })
    vi.stubGlobal('setTimeout', refused)

    try {
      await built.bootstrap()

      expect(refused).not.toHaveBeenCalled()
      expect((await built.request('/ping')).status).toBe(200)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // What a plugin opened before it got stuck still has to be released.
  it('runs the onClose a plugin added before it outlasted the limit', async () => {
    const stuck = hanging()
    const onClose = vi.fn()
    const built = newApp().use(async ({ server }) => {
      server.onClose(onClose)
      await stuck.wait()
    })
    fakeClock()

    await timeoutOf(built.bootstrap(), stuck.started)
    await built.close()

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  // close() waits for the boot, so a boot that never ends would hold it too.
  it('ends a close() called while a plugin hangs, once the limit has passed', async () => {
    const stuck = hanging()
    const built = newApp().use(() => stuck.wait())
    fakeClock()

    const booting = watch(built.bootstrap())
    await stuck.started
    const closing = built.close()
    const closed = watch(closing)

    await advance(LIMIT - 1)
    expect(closed.settled).toBe(false)

    await advance(1)
    expect(closed).toEqual({ settled: true, error: undefined })
    expect(booting.error).toBeInstanceOf(ErrPluginTimeout)
  })

  // A plugin still running after start-up failed must not add to a server that is gone.
  it('refuses what a plugin adds after its limit', async () => {
    const stuck = hanging()
    const added = Promise.withResolvers<unknown>()
    const built = newApp().use(async ({ server }) => {
      await stuck.wait()
      try {
        server.onClose(() => {})
        added.resolve(undefined)
      } catch (err) {
        added.resolve(err)
        throw err
      }
    })
    fakeClock()

    await timeoutOf(built.bootstrap(), stuck.started)
    stuck.release()

    const err = await added.promise
    expect(err).toBeInstanceOf(ErrConfiguration)
    expect((err as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })

  // A listener's default must not come from the application, which may have none.
  it("holds a listener to 10 seconds when only the application's own server has no limit", async () => {
    const stuck = hanging()
    const built = newApp()
      .server(() => ({ pluginTimeout: 0 }))
      .listener('admin', l => l.use(() => stuck.wait()))
    fakeClock()

    await timeoutOf(built.bootstrap(), stuck.started)
  })

  // Most plugins a factory makes have no name: where it is used is then all there is to find it by.
  it.each<[string, (wait: () => Promise<void>) => { bootstrap(): Promise<unknown> }]>([
    ['a plugin', wait => newApp().mount(new Router('/billing').use(async () => await wait()).get('/', () => 'b'))],
    [
      'an onReady hook',
      wait =>
        newApp().mount(
          new Router('/billing')
            .use(({ server }) => {
              server.onReady(async () => await wait())
            })
            .get('/', () => 'b'),
        ),
    ],
  ])('says where %s with no name that outlasted the limit is', async (kind, build) => {
    const stuck = hanging()
    const built = build(() => stuck.wait())
    fakeClock()

    const err = await timeoutOf(built.bootstrap(), stuck.started)
    const [line] = err.message.split('\n')

    expect(line).toContain(`${kind} with no name`)
    expect(line).toContain('/billing')
  })

  // Its own reason is the useful one, and its timer would hold the process until the limit passed.
  it.each<[string, (fail: () => Promise<void>) => { bootstrap(): Promise<unknown> }]>([
    ['a plugin', fail => newApp().use(fail)],
    ['an onReady hook', fail => newApp().onReady(fail)],
  ])('fails with what %s failed with before its limit, and leaves no timer behind', async (_what, build) => {
    const boom = new Error('connection refused')
    const built = build(async () => {
      await new Promise(resolve => setImmediate(resolve))
      throw boom
    })
    fakeClock()

    await expect(built.bootstrap()).rejects.toBe(boom)

    expect(vi.getTimerCount()).toBe(0)
  })

  // Workers throws on a timer at module scope: an async plugin that waits for nothing needs none.
  it('boots an async plugin and hook that have already finished where a timer cannot be set', async () => {
    const built = createWebApplication({ container: new CaffeineIoC({ decorators: false }) })
      .logger(l => l.disable())
      .use(async ({ server }) => {
        server.mount(new Router('/ping').get('/', () => 'pong'))
      })
      .onReady(async () => {})
    app = built
    vi.stubGlobal('setTimeout', () => {
      throw new Error('timers are not allowed here')
    })

    try {
      await built.bootstrap()

      expect((await built.request('/ping')).status).toBe(200)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // A promise alone keeps no process alive: without the timer it would exit in silence, start-up neither done nor failed.
  it('fails start-up in a process that nothing else keeps alive', async () => {
    const script = `
      import { createWebApplication } from '@caffeinejs/http'
      import { Millisecond } from '@caffeinejs/std/duration'
      const app = createWebApplication()
        .logger(l => l.disable())
        .server(() => ({ pluginTimeout: 50 * Millisecond }))
        .use(() => new Promise(() => {}))
      app.bootstrap().catch(err => console.log(err.code))
    `
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', script], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
    })

    expect(stdout).toBe('ERR_PLUGIN_TIMEOUT\n')
  })
})
