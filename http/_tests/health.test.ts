import { ApplicationHealth, HealthIndicator, type HealthReport, down, up } from '@caffeinejs/application/health'
import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { Scopes, type Ctor } from '@caffeinejs/di'
import { describe, it, expect } from 'vitest'

import { createWebApplication, type WebApplication } from '../application.js'
import { healthProbes } from '../core/health/index.js'
import type { HealthProbesBuilder } from '../core/health/probes_builder.js'
import { authentication } from '../core/security/security.js'
import { Authentication, Authorize, Controller, Get, Health } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

class DownIndicator extends HealthIndicator {
  get name(): string {
    return 'db'
  }

  check(): HealthReport {
    return down('connection refused')
  }
}

class DegradedIndicator extends HealthIndicator {
  get name(): string {
    return 'metrics'
  }

  override get critical(): boolean {
    return false
  }

  check(): HealthReport {
    return down('unreachable')
  }
}

class UpIndicator extends HealthIndicator {
  get name(): string {
    return 'cache'
  }

  check(): HealthReport {
    return up()
  }
}

class CountingIndicator extends HealthIndicator {
  calls = 0

  get name(): string {
    return 'counted'
  }

  check(): HealthReport {
    this.calls++
    return up()
  }
}

/** Passes, but only after far longer than any budget the tests below set. */
class SlowIndicator extends HealthIndicator {
  get name(): string {
    return 'slow'
  }

  check(signal: AbortSignal): Promise<HealthReport> {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(up()), 1_000)
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          resolve(down('aborted'))
        },
        { once: true },
      )
    })
  }
}

function bindIndicators(app: WebApplication, ...indicators: Array<Ctor<HealthIndicator> | HealthIndicator>): void {
  for (const indicator of indicators) {
    if (typeof indicator === 'function') {
      app.container.bind(indicator, t => t.toSelf().extends(HealthIndicator))
    } else {
      app.container.bind(indicator.constructor as Ctor<HealthIndicator>, t =>
        t.toValue(indicator).extends(HealthIndicator),
      )
    }
  }
}

async function start(
  configure?: (health: HealthProbesBuilder) => void,
  ...indicators: Array<Ctor<HealthIndicator> | HealthIndicator>
): Promise<WebApplication> {
  const app = createWebApplication({ adapter: adapter() }).use(healthProbes(configure ?? (() => {})))

  bindIndicators(app, ...indicators)
  await app.run()

  return app
}

const probe = (app: WebApplication, url: string) => app.request(url)

describe('health probes', () => {
  it('mounts the three probes with kubernetes paths', async () => {
    const app = await start()

    try {
      expect((await probe(app, '/livez')).status).toBe(200)
      expect((await probe(app, '/readyz')).status).toBe(200)
      expect((await probe(app, '/startupz')).status).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('does not mount them when the feature is disabled', async () => {
    const app = await start(h => h.enabled(false))

    try {
      expect((await probe(app, '/readyz')).status).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('does not mount them when health was never configured and Kubernetes is absent', async () => {
    const app = createWebApplication({ adapter: adapter() })
    await app.run()

    try {
      expect((await probe(app, '/readyz')).status).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('serves custom paths', async () => {
    const app = await start(h => h.paths({ ready: '/health/ready' }))

    try {
      expect((await probe(app, '/health/ready')).status).toBe(200)
      expect((await probe(app, '/readyz')).status).toBe(404)
      expect((await probe(app, '/livez')).status).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('fails readiness while keeping liveness up when a critical indicator is down', async () => {
    const app = await start(undefined, DownIndicator)

    try {
      const ready = await probe(app, '/readyz')

      expect(ready.status).toBe(503)
      expect(await ready.text()).toBe('readyz check failed')

      // The whole reason the probes are separate: a failing dependency must never restart the container.
      expect((await probe(app, '/livez')).status).toBe(200)
      expect((await probe(app, '/startupz')).status).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('stays ready when a non-critical indicator is down', async () => {
    const app = await start(undefined, DegradedIndicator, UpIndicator)

    try {
      expect((await probe(app, '/readyz')).status).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('discovers an indicator bound on the container', async () => {
    const app = await start(undefined, DownIndicator)

    try {
      expect((await probe(app, '/readyz')).status).toBe(503)
    } finally {
      await app.close()
    }
  })

  it('discovers an indicator instance bound on the container', async () => {
    const app = await start(undefined, new DownIndicator())

    try {
      expect((await probe(app, '/readyz')).status).toBe(503)
    } finally {
      await app.close()
    }
  })

  it('answers from a request-scoped indicator, built for the request the probe serves', async () => {
    const app = createWebApplication({ adapter: adapter() }).use(healthProbes(h => h.verbose()))
    app.container.bind(UpIndicator, t => t.toSelf().lifetime(Scopes.REQUEST).extends(HealthIndicator))
    await app.run()

    try {
      const response = await probe(app, '/readyz?verbose')

      expect(response.status).toBe(200)
      expect(await response.text()).toContain('cache')
    } finally {
      await app.close()
    }
  })

  // The probes answer whoever can reach them, so the cause goes to the application's logger alone.
  it('keeps why an indicator cannot be built out of the verbose body, and logs it', async () => {
    const cause = new Error('no such file: /etc/keys/db.pem')

    class Unbuildable extends UpIndicator {
      constructor() {
        super()
        throw cause
      }
    }

    const logged: unknown[] = []
    const logger: Logger = {
      ...newNoopLogger(),
      error: (fields: unknown) => void logged.push((fields as { err?: unknown }).err),
    }
    const app = createWebApplication({ adapter: adapter(), logger }).use(healthProbes(h => h.verbose()))
    app.container.bind(Unbuildable, t => t.toSelf().lifetime(Scopes.REQUEST).extends(HealthIndicator))
    await app.run()

    try {
      const response = await probe(app, '/readyz?verbose')
      const body = await response.text()

      expect(response.status).toBe(503)
      expect(body.split('\n')).toContain('[-]indicators failed')
      expect(body).not.toContain(cause.message)
      expect(logged).toHaveLength(1)
      expect(logged[0]).toBe(cause)
    } finally {
      await app.close()
    }
  })

  // One evaluation serves every caller: a second transport polling the same application — Watt, say — must not
  // double the load the probes put on a dependency.
  it('answers the routes and in-process callers from one shared evaluation', async () => {
    const indicator = new CountingIndicator()
    const app = await start(undefined, indicator)

    try {
      const [response, result] = await Promise.all([
        probe(app, '/readyz'),
        app.container.get(ApplicationHealth).readiness(),
      ])

      expect(response.status).toBe(200)
      expect(result.ok).toBe(true)
      expect(indicator.calls).toBe(1)
    } finally {
      await app.close()
    }
  })

  it('applies its budgets to every caller of the application health', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .install(Health(h => h.indicatorTimeout(20)))
      .use(healthProbes())
    bindIndicators(app, SlowIndicator)
    await app.run()

    try {
      const result = await app.container.get(ApplicationHealth).readiness()

      expect(result.ok).toBe(false)
      expect(result.outcomes).toMatchObject([{ name: 'slow', status: 'down' }])
    } finally {
      await app.close()
    }
  })

  // An application polled by something other than HTTP still tunes the evaluation here.
  it('applies its budgets with the probes switched off', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .install(Health(h => h.indicatorTimeout(20)))
      .use(healthProbes(p => p.enabled(false)))
    bindIndicators(app, SlowIndicator)
    await app.run()

    try {
      expect((await probe(app, '/readyz')).status).toBe(404)
      expect((await app.container.get(ApplicationHealth).readiness()).ok).toBe(false)
    } finally {
      await app.close()
    }
  })

  it('answers HEAD without a body', async () => {
    const app = await start()

    try {
      const response = await app.request('/readyz', { method: 'HEAD' })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('')
    } finally {
      await app.close()
    }
  })

  it('marks probe responses as uncacheable', async () => {
    const app = await start()

    try {
      const response = await probe(app, '/readyz')

      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    } finally {
      await app.close()
    }
  })

  describe('verbose', () => {
    it('is ignored unless enabled', async () => {
      const app = await start(undefined, UpIndicator)

      try {
        expect(await (await probe(app, '/readyz?verbose')).text()).toBe('ok')
      } finally {
        await app.close()
      }
    })

    it('lists the checks when enabled', async () => {
      const app = await start(h => h.verbose(), UpIndicator, DownIndicator)

      try {
        const response = await probe(app, '/readyz?verbose')

        const text = await response.text()

        expect(response.status).toBe(503)
        expect(text).toContain('[+]cache ok')
        expect(text).toContain('[-]db failed: connection refused')
        expect(text).toContain('readyz check failed')
      } finally {
        await app.close()
      }
    })
  })

  describe('exclude', () => {
    it('is ignored unless enabled, so a query string cannot make readiness lie', async () => {
      const app = await start(undefined, DownIndicator)

      try {
        expect((await probe(app, '/readyz?exclude=db')).status).toBe(503)
      } finally {
        await app.close()
      }
    })

    it('skips the named indicators when enabled', async () => {
      const app = await start(h => h.exclude(), DownIndicator, UpIndicator)

      try {
        expect((await probe(app, '/readyz?exclude=db')).status).toBe(200)
        expect((await probe(app, '/readyz?exclude=db,cache')).status).toBe(200)
        expect((await probe(app, '/readyz?exclude=cache')).status).toBe(503)
      } finally {
        await app.close()
      }
    })
  })

  // Declared last: the container snapshots the controller registry when it is constructed, so a controller
  // declared inside an earlier test would be picked up by every app built after it.
  it('keeps the probes reachable while an authorized route rejects anonymous callers', async () => {
    @Controller('/secured')
    @Authorize()
    class SecuredController {
      @Get('/data')
      data() {
        return {}
      }
    }

    void [SecuredController]

    const app = createWebApplication({ adapter: adapter() })
      .install(
        Authentication(auth =>
          auth.addJWTBearer(o => o.secret('a-very-long-development-secret-value').allowAnyIssuer().allowAnyAudience()),
        ),
      )
      .use(authentication())
      .use(healthProbes())

    await app.run()

    try {
      expect((await probe(app, '/secured/data')).status).toBe(401)
      expect((await probe(app, '/readyz')).status).toBe(200)
      expect((await probe(app, '/livez')).status).toBe(200)
    } finally {
      await app.close()
    }
  })
})
