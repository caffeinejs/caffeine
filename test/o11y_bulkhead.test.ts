import { CaffeineIoC } from '@caffeinejs/di'
import { createWebApplication, Router } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { O11y } from '@caffeinejs/o11y'
import { o11y } from '@caffeinejs/o11y/http'
import { decorate } from '@caffeinejs/resilience'
import { bulkhead } from '@caffeinejs/resilience/bulkhead'
import { Second } from '@caffeinejs/std/duration'
import { context } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { type ReadableSpan, type SpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * A bulkhead of `@caffeinejs/resilience` called under `o11y()` of `@caffeinejs/o11y`: a call that waits is started by the
 * request that frees the slot, and what it does belongs to the trace of the request that made it.
 */
describe('a bulkhead under o11y()', () => {
  let close: (() => Promise<void>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
    context.disable()
  })

  it('traces a call that waited for its slot under its own request', async () => {
    const ended: ReadableSpan[] = []
    const recorded = Promise.withResolvers<void>()
    const latch: SpanProcessor = {
      onStart: () => undefined,
      // The two requests and the work of each; the span of each handler is not looked at.
      onEnd: span => {
        if (span.name !== 'handler' && ended.push(span) === 4) {
          recorded.resolve()
        }
      },
      forceFlush: async () => undefined,
      shutdown: async () => undefined,
    }
    const tracerProvider = new TracerProvider({ spanProcessors: [latch] })
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())

    const pool = bulkhead({ name: 'ledger', maxConcurrentCalls: 1, maxQueuedCalls: 1, maxWaitDuration: 5 * Second })
    const running = Promise.withResolvers<void>()
    const waiting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const work = decorate(pool, async (path: string) => {
      tracerProvider.getTracer('app').startSpan(`work ${path}`).end()
      if (path === '/first') {
        running.resolve()
        await held.promise
      }
      return path
    })
    const app = createWebApplication({
      adapter: node(),
      container: new CaffeineIoC({ decorators: false }),
      logger: false,
    })
      .install(O11y(o => o.tracerProvider(tracerProvider)))
      .use(o11y())
      .mount(
        new Router('/first').get('/', () => work('/first')),
        new Router('/second').get('/', () => {
          const call = work('/second')
          waiting.resolve()
          return call
        }),
      )
    close = async () => {
      await app.close()
      await tracerProvider.shutdown()
    }
    await app.bootstrap()

    const first = app.request('/first')
    await running.promise
    const second = app.request('/second')
    await waiting.promise
    expect(pool.metrics().queuedCalls).toBe(1)
    held.resolve()
    await Promise.all([first, second])
    await recorded.promise

    const traceOf = (name: string): string | undefined => ended.find(span => span.name === name)?.spanContext().traceId
    expect(traceOf('GET /first')).toMatch(/^[0-9a-f]{32}$/)
    expect(traceOf('GET /second')).not.toBe(traceOf('GET /first'))
    expect(traceOf('work /first')).toBe(traceOf('GET /first'))
    expect(traceOf('work /second')).toBe(traceOf('GET /second'))
  })
})
