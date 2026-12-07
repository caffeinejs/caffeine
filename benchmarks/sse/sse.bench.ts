import { createWebApplication, Router, SSE, SSEChannel, type SSESubscription } from '@caffeinejs/http'
import { bench, do_not_optimize, group, run, summary } from 'mitata'

// What sending server-sent events costs.
//
// 10 000 events go through one stream, read to its end through `app.fetch`: `SSE()` of `{ data: { n } }` events, against
// the baseline the repository has today, an async generator of pre-formatted `data: {"n":…}\n\n` strings under
// `.produces('text/event-stream')`. Each sample checks the count of bytes it read. `SSE()` also sends a comment line as
// the stream opens, which the baseline does not.
//
// A channel publishes one event to N subscribers, which each read it: the event is encoded once, however many read it.
// Each sample checks that `publish` reached N and that N frames were read.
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
    SSE(
      (async function* () {
        for (let n = 0; n < EVENTS; n++) {
          yield { data: { n } }
        }
      })(),
    ),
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

const row = { id: 42, user: 'ada', text: 'hello world' }
const rooms: { readonly count: number; readonly channel: SSEChannel; readonly members: SSESubscription[] }[] = []
const leaving: AbortController[] = []

for (const count of [1, 100, 10_000]) {
  const channel = new SSEChannel()
  const members = Array.from({ length: count }, () => {
    // One signal each: a subscription listens on its own.
    const leave = new AbortController()
    leaving.push(leave)
    return channel.subscribe(leave.signal)
  })
  rooms.push({ count, channel, members })
}

async function publish(room: (typeof rooms)[number]): Promise<number> {
  const reached = room.channel.publish({ data: row })
  if (reached !== room.count) {
    throw new Error(`publish reached ${reached} subscribers, expected ${room.count}`)
  }

  const frames = await Promise.all(room.members.map(member => member.next()))
  const read = frames.filter(frame => frame.done !== true).length
  if (read !== room.count) {
    throw new Error(`${read} frames were read, expected ${room.count}`)
  }
  return read
}

group('one publish to N subscribers', () => {
  summary(() => {
    for (const room of rooms) {
      bench(`${room.count} subscribers`, async () => do_not_optimize(await publish(room)))
    }
  })
})

await run({ colors: process.stdout.isTTY === true })

for (const leave of leaving) {
  leave.abort()
}
await app.close()
