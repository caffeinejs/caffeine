import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { context, createContextKey, ROOT_CONTEXT } from '@opentelemetry/api'
import { afterEach, describe, expect, it } from 'vitest'

import { o11y } from '../../http/http.js'
import { O11y } from '../../o11y.js'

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
