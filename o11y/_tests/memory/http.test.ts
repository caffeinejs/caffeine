import { createWebApplication, Router } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { context, createContextKey, ROOT_CONTEXT } from '@opentelemetry/api'
import { afterEach, describe, expect, it } from 'vitest'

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

// An SDK the application does not manage stays registered after it closes, and the API holds its context manager for as
// long as the process lives. A process that boots one application after another must not keep every one of them.
describe('o11y() memory', { timeout: 30_000 }, () => {
  afterEach(() => {
    context.disable()
  })

  // Work a handler started may keep the request's signal past its answer; the request it recorded must still go.
  it('lets a recorded request be collected while work it started holds its signal', async () => {
    const h = telemetryHarness()
    let held: AbortSignal | undefined
    let request: WeakRef<object> | undefined
    const app = createWebApplication({ logger: false })
      .install(
        O11y(o => {
          h.register(o.contextManager)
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
      await h.spans(1)

      expect(await collected(request!)).toBe(true)
      expect(held?.aborted).toBe(false)
    } finally {
      await app.close()
      await h.close()
    }
  })

  it('lets a closed application be collected while its context manager stays registered', async () => {
    const run = async (): Promise<WeakRef<object>> => {
      const app = createWebApplication({ adapter: node(), logger: false })
        .install(
          O11y(o => {
            o.sdk({
              start: () => {
                context.setGlobalContextManager(o.contextManager)
              },
              shutdown: async () => undefined,
            })
          }),
        )
        .use(o11y())
      await app.bootstrap()
      const ref = new WeakRef<object>(app.container)
      await app.close()
      return ref
    }

    const container = await run()
    const gone = await collected(container)
    const kMark = createContextKey('mark')
    const carried = context.with(ROOT_CONTEXT.setValue(kMark, true), () => context.active().getValue(kMark))

    // Unregistered, the manager would hold nothing and the container would go whatever the hooks captured.
    expect(carried).toBe(true)
    expect(gone).toBe(true)
  })
})
