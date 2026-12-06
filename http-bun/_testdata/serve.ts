// Run by `bun` from bun.test.ts: serves the built package with the Bun adapter, as `.server(...)` settings,
// `run(...)` options and the fixture's own flags from argv say. Prints a line for each `serverCallback`, then one with
// where the application and its listener listen.
import { createInterface } from 'node:readline'

import { $p, Args, Controller, createWebApplication, Get, Post, Router, type IContext } from '@caffeinejs/http'
import { testTLS } from '@caffeinejs/testing/tls'

import { bun } from '../dist/index.js'

const settings = JSON.parse(process.argv[2] ?? '{}') as Record<string, unknown>
const runOptions = JSON.parse(process.argv[3] ?? '{}') as Record<string, unknown>
const flags = JSON.parse(process.argv[4] ?? '{}') as {
  listener?: boolean
  failCallback?: boolean
  backgroundWork?: boolean
  aborts?: boolean
}

if (settings.https === true) {
  settings.https = testTLS()
}

@Controller('/who')
class WhoController {
  @Get('/')
  @Args([$p.context(), $p.address()])
  who(ctx: IContext, ip: string | undefined) {
    return { platform: ctx.platform.name, ip, remoteAddress: ctx.server.remoteAddress }
  }
}
void WhoController

// Answers with the body and every header the route read.
@Controller('/echo')
class EchoController {
  @Post('/')
  @Args([$p.body(), $p.header()])
  echo(body: unknown, headers: Record<string, string>) {
    return { body, headers }
  }
}
void EchoController

let callbackPort: number | undefined

const app = createWebApplication({ adapter: bun() })
  .server(() => settings)
  .serverCallback((_, server) => {
    callbackPort = server.port
    console.log(JSON.stringify({ callback: server.port }))
    if (flags.failCallback === true) {
      throw new Error('callback failed')
    }
  })
  .shutdown(s => s.signals(['SIGTERM']))

if (flags.listener === true) {
  app.listener('admin', l =>
    l
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .mount(new Router('/admin').get('/').handler(() => ({ admin: true }))),
  )
}

// Answers once the process is told to stop: a request in flight when the shutdown starts.
app.mount(
  new Router('/hold').get('/').handler(async () => {
    console.log(JSON.stringify({ held: true }))
    await new Promise(resolve => process.once('SIGTERM', resolve))
    return { drained: true }
  }),
)

// Prints how each request ends, for a client that leaves before the answer or while it streams.
if (flags.aborts === true) {
  const print = (hook: string) => (ctx: IContext) => console.log(JSON.stringify({ hook, path: ctx.req.path }))
  app
    .onResponse(print('onResponse'))
    .onRequestAborted(print('onRequestAborted'))
    .onRequestEnd(print('onRequestEnd'))
    .mount(
      new Router('/wait').get('/').handler(async ctx => {
        const left = new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }))
        console.log(JSON.stringify({ waiting: true }))
        await left
        return 'late'
      }),
      new Router('/endless').get('/').handler(
        () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(16 * 1024))
            },
          }),
      ),
    )
}

const work = Promise.withResolvers<void>()
if (flags.backgroundWork === true) {
  app
    .shutdown(s => s.drainDelay(0))
    .onClose(() => console.log(JSON.stringify({ onClose: true })))
    .mount(
      new Router('/work').get('/').handler(ctx => {
        const waitUntil = ctx.server.waitUntil!
        waitUntil(work.promise.then(() => console.log(JSON.stringify({ workCompleted: true }))))
        return 'answered'
      }),
    )
}

try {
  await app.run(runOptions)
} catch (err) {
  if (flags.failCallback !== true) {
    throw err
  }

  // Whether the server the callback was handed still answers once start-up has failed.
  const reachable = await fetch(`http://127.0.0.1:${callbackPort}/who`).then(
    () => true,
    () => false,
  )
  console.log(JSON.stringify({ failed: (err as Error).message.split('\n')[0], reachable }))
  process.exit(1)
}

const { host, origin, path } = app.address!
const admin = flags.listener === true ? app.listeners.get('admin')!.address!.origin : undefined
console.log(JSON.stringify({ host, origin, path, admin }))

if (flags.backgroundWork === true) {
  const input = createInterface({ input: process.stdin })
  const commands = input[Symbol.asyncIterator]()

  try {
    if ((await commands.next()).value !== 'close') {
      throw new Error('Expected close command')
    }
    const closing = app.close()
    // Let teardown start, then read the closing engine's response before acknowledging shutdown.
    await new Promise<void>(resolve => setImmediate(resolve))
    const response = await app.request('/who')
    await response.text()
    console.log(JSON.stringify({ closingStatus: response.status }))

    if ((await commands.next()).value !== 'release') {
      throw new Error('Expected release command')
    }
    work.resolve()
    await closing
    console.log(JSON.stringify({ closed: true }))
  } finally {
    work.resolve()
    input.close()
  }
}
