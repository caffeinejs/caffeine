import { describe, expect, it, onTestFinished } from 'vitest'

import { createWebApplication } from '../../../application.js'
import { compression } from '../../compress/compress.js'
import { Router } from '../../routing/programmatic/programmatic.js'
import { SSE } from '../sse.js'

const PREAMBLE = ':\n\n'

describe('SSE() under compression()', () => {
  it("sends each compressed event as it is produced, not when the coder's buffer fills", async () => {
    const held = Promise.withResolvers<void>()
    const served = createWebApplication()
      .use(compression(c => c.compressible(() => true)))
      .mount(
        new Router('/s').get('/held').handler(ctx => {
          ctx.header('cache-control', 'no-cache')
          return SSE(async function* () {
            yield 'one'
            await held.promise
            yield 'two'
          })
        }),
      )
    await served.bootstrap()
    // A failed read leaves the source held: let it go before the app closes.
    onTestFinished(async () => {
      held.resolve()
      await served.close()
    })

    const res = await served.fetch(new Request('http://localhost/s/held', { headers: { 'accept-encoding': 'gzip' } }))
    expect(res.headers.get('content-encoding')).toBe('gzip')
    const reader = res.body!.pipeThrough(new DecompressionStream('gzip')).getReader()
    onTestFinished(() => reader.cancel().catch(() => undefined))
    const decoder = new TextDecoder()
    const first = `${PREAMBLE}data: one\n\n`
    let text = ''
    while (text.length < first.length) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      text += decoder.decode(value, { stream: true })
    }
    expect(text).toBe(first)

    held.resolve()
    let rest = ''
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      rest += decoder.decode(next.value, { stream: true })
    }
    expect(rest).toBe('data: two\n\n')
  })
})
