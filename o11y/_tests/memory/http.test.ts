import { createWebApplication, Router } from '@caffeinejs/http'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { o11y } from '../../http/http.js'
import { O11y } from '../../o11y.js'
import { telemetryHarness } from '../../otel.testkit.js'

// Collects until `ref` is gone, or the budget is. Each collection opens a turn of its own: `deref` keeps its target alive
// until the turn it is called in ends.
async function collected(ref: WeakRef<object>): Promise<boolean> {
  const deadline = performance.now() + 10 * Second
  do {
    await new Promise(resolve => setImmediate(resolve))
    globalThis.gc!()
    if (ref.deref() === undefined) {
      return true
    }
  } while (performance.now() < deadline)
  return false
}

describe('o11y() memory', { timeout: 30_000 }, () => {
  // Work a handler started may keep the request's signal past its answer; the request it recorded must still go.
  it('lets a recorded request be collected while work it started holds its signal', async () => {
    const h = telemetryHarness()
    let held: AbortSignal | undefined
    let request: WeakRef<object> | undefined
    const app = createWebApplication({ logger: false })
      .install(
        O11y(o => {
          h.register()
          o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
        }),
      )
      .use(o11y())
      .mount(
        new Router('/s').get('/').handler(ctx => {
          held = ctx.signal
          request = new WeakRef(ctx)
          return 'ok'
        }),
      )
    await app.bootstrap()
    try {
      const res = await app.request('/s')
      expect(await res.text()).toBe('ok')
      // The handler's span, then the request's.
      await h.spans(2)

      expect(await collected(request!)).toBe(true)
      expect(held?.aborted).toBe(false)
    } finally {
      await app.close()
      await h.close()
    }
  })
})
