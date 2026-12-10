import { createWebApplication, Router, SSE } from '@caffeinejs/http'
import { bench, do_not_optimize, group, run, summary } from 'mitata'

// What sending server-sent events costs.
//
// 10 000 events go through one stream, read to its end through `app.fetch`: `SSE()` of `{ data: { n } }` events, against
// the baseline the repository has today, an async generator of pre-formatted `data: {"n":…}\n\n` strings under
// `.produces('text/event-stream')`. Each sample checks the count of bytes it read. `SSE()` also sends a comment line as
// the stream opens, which the baseline does not.
//
// Programmatic routes only: this package compiles with legacy decorators.

const EVENTS = 10_000
const OPENING = ':\n\n'
const ENCODER = new TextEncoder()

const line = (n: number): string => `data: {"n":${n}}\n\n`

let lines = 0
for (let n = 0; n < EVENTS; n++) {
  lines += ENCODER.encode(line(n)).byteLength
}

const app = createWebApplication().mount(
  new Router('/stream').get('/sse').handler(() =>
    SSE(async function* () {
      for (let n = 0; n < EVENTS; n++) {
        yield { data: { n } }
      }
    }),
  ),
  new Router('/stream')
    .get('/baseline')
    .produces('text/event-stream')
    .handler(async function* () {
      for (let n = 0; n < EVENTS; n++) {
        yield line(n)
      }
    }),
)

await app.bootstrap()

/** The whole body of `path`, as the count of bytes read. */
async function drain(path: string): Promise<number> {
  const res = await app.fetch(new Request(`http://localhost${path}`))
  if (res.status !== 200) {
    throw new Error(`${path} answered ${res.status}: ${await res.text()}`)
  }

  const reader = res.body!.getReader()
  let size = 0
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.byteLength
  }
  return size
}

async function stream(path: string, expected: number): Promise<number> {
  const size = await drain(path)
  if (size !== expected) {
    throw new Error(`${path} sent ${size} bytes, expected ${expected}`)
  }
  return size
}

group('10 000 events through one stream', () => {
  summary(() => {
    bench('SSE()', async () => do_not_optimize(await stream('/stream/sse', OPENING.length + lines)))
    bench('baseline: generator of pre-formatted strings', async () =>
      do_not_optimize(await stream('/stream/baseline', lines)))
  })
})

await run({ colors: process.stdout.isTTY === true })

await app.close()
