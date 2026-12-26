import { afterEach, describe, expect, it } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { createReadStream, mkdtempSync } from 'node:fs'
import { Agent, get as httpGet, request as httpRequest } from 'node:http'
import { connect } from 'node:http2'
import { get as httpsGet } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Stream } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { newNoopLogger } from '@caffeinejs/application/logger'
import {
  $p,
  Args,
  Controller,
  createWebApplication,
  ErrConfiguration,
  Get,
  Post,
  Router,
  type IContext,
} from '@caffeinejs/http'
import { Byte, KiB } from '@caffeinejs/std/bytes'
import { testTLS, testTLSCertificate } from '@caffeinejs/testing/tls'

import { bun } from './bun.js'
import type { BunListen } from './settings.js'

const fixture = fileURLToPath(new URL('./_testdata/serve.ts', import.meta.url))

describe('bun() outside Bun', () => {
  it('refuses to start where Bun.serve is missing, so a Node process never serves nothing', async () => {
    const runtime = Bun as unknown as { serve: unknown }
    const serve = runtime.serve
    runtime.serve = undefined

    try {
      const app = createWebApplication({ adapter: bun() })

      const failure = await app.bootstrap().then(
        () => undefined,
        (err: unknown) => err,
      )

      expect(failure).toBeInstanceOf(ErrConfiguration)
      expect((failure as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
      await app.close()
    } finally {
      runtime.serve = serve
    }
  })
})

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

/** What a test closes once it is over: the applications it started and the processes it spawned. */
const apps: Array<{ close(): Promise<void> }> = []
const children: ChildProcess[] = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close().catch(() => undefined)))
  await Promise.all(
    children.splice(0).map(
      child =>
        new Promise<void>(resolve => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve()
            return
          }
          child.once('exit', () => resolve())
          child.kill('SIGKILL')
        }),
    ),
  )
})

/** An application on `bun()`, as `.server(...)` settings say, answering `/who` and `/echo`. */
function application(settings: object) {
  return createWebApplication({ adapter: bun() }).server(() => settings)
}

type BunApplication = ReturnType<typeof application>

/** Runs an application, set up by `setup`, on Bun's server in this process; closed once the test is over. */
async function serve(settings: object, options: BunListen = {}, setup?: (app: BunApplication) => void) {
  const app = application(settings)
  setup?.(app)
  apps.push(app)
  await app.run(options)
  const { host, origin, path } = app.address!

  return { app, host, origin, path }
}

/** One line the fixture printed: where it listens, or that a request reached `/hold`. */
type Line = Record<string, unknown>

/** A `bun` process serving the fixture, for a test that needs the process to exit on SIGTERM. */
interface Spawned {
  readonly child: ChildProcess
  readonly origin: string
  /** Resolves with the first line `matches` takes, printed or still to come; rejects if the process exits first. */
  line(matches: (line: Line) => boolean): Promise<Line>
}

/** Starts the fixture with `settings`, and resolves once it prints where it listens; rejects if it exits first. */
async function spawnFixture(settings: object): Promise<Spawned> {
  const child = spawn('bun', [fixture, JSON.stringify(settings)], { stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)

  const lines: Line[] = []
  const waiting = new Set<() => void>()
  let buffered = ''
  let stderr = ''
  let exit: number | null | undefined

  child.stderr!.on('data', chunk => (stderr += String(chunk)))
  child.stdout!.on('data', chunk => {
    buffered += String(chunk)
    let end: number
    while ((end = buffered.indexOf('\n')) !== -1) {
      const text = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      // The logger's own lines are not JSON: only the fixture's are.
      try {
        lines.push(JSON.parse(text) as Line)
      } catch {
        continue
      }
      waiting.forEach(wake => wake())
    }
  })
  child.once('exit', code => {
    exit = code
    waiting.forEach(wake => wake())
  })
  // No `bun` to start, as without one on PATH: fail the waiters at once rather than wait for an exit that never comes.
  child.once('error', err => {
    exit = null
    stderr += String(err)
    waiting.forEach(wake => wake())
  })

  const line = (matches: (line: Line) => boolean): Promise<Line> =>
    new Promise((resolve, reject) => {
      const wake = (): void => {
        const found = lines.find(matches)
        if (found !== undefined) {
          waiting.delete(wake)
          resolve(found)
        } else if (exit !== undefined) {
          waiting.delete(wake)
          reject(new Error(`bun exited with ${exit} first: ${stderr}`))
        }
      }
      waiting.add(wake)
      wake()
    })

  const where = await line(printed => 'origin' in printed)
  return { child, origin: where.origin as string, line }
}

function exited(child: ChildProcess): Promise<number | null> {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode)
      return
    }
    child.once('exit', code => resolve(code))
  })
}

// A body of `parts`, one chunk each, that declares no length: fetch sends it chunked.
function chunked(...parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(encoder.encode(part))
      }
      controller.close()
    },
  })
}

// A GET `path` over HTTP/2 in cleartext, from a client that opens with the preface: the status and the body.
async function getHTTP2(origin: string, path: string): Promise<{ status: number; body: string }> {
  const session = connect(origin)

  try {
    return await new Promise((resolve, reject) => {
      session.once('error', reject)
      const stream = session.request({ ':path': path })
      let status = 0
      let body = ''
      stream.once('response', headers => (status = headers[':status']!))
      stream.on('data', chunk => (body += String(chunk)))
      stream.once('error', reject)
      stream.once('end', () => resolve({ status, body }))
    })
  } finally {
    session.destroy()
  }
}

const LOCAL = { listen: { host: '127.0.0.1', port: 0 } }
const WHO = { platform: 'fetch', ip: '127.0.0.1', remoteAddress: '127.0.0.1' }

describe('bun() on Bun', () => {
  it("reports Bun's socket peer through ctx.server and the address picker with a trusted proxy", async () => {
    const { origin } = await serve({ ...LOCAL, trustProxy: '127.0.0.1' })

    const res = await fetch(`${origin}/who`, { headers: { 'x-forwarded-for': '203.0.113.1' } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ platform: 'fetch', ip: '127.0.0.1', remoteAddress: '127.0.0.1' })
  })

  it('lets registered work outlive a live response and drains it before onClose', async () => {
    const work = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const events: string[] = []
    const { app, origin } = await serve(LOCAL, {}, app =>
      app
        .shutdown(s => s.drainDelay(0))
        .onClose(() => void events.push('onClose'))
        .serverCallback((_, server) => {
          const stop = server.stop.bind(server)
          server.stop = async closeActiveConnections => {
            await stop(closeActiveConnections)
            stopped.resolve()
          }
        })
        .mount(
          new Router('/work').get('/').handler(ctx => {
            ctx.server.waitUntil!(work.promise.then(() => void events.push('workCompleted')))
            return 'answered'
          }),
        ),
    )
    const response = await fetch(`${origin}/work`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('answered')

    const closing = app.close()
    // Bun has stopped and a turn has passed: only the work still holds the close, short of onClose.
    await stopped.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(events).toEqual([])

    work.resolve()
    await closing
    expect(events).toEqual(['workCompleted', 'onClose'])
  })

  it('listens on localhost on a port the OS assigns when nothing is set', async () => {
    const { host, origin } = await serve({})
    const port = Number(new URL(origin).port)

    // Bun reports the address `localhost` resolved to, as Node does.
    expect(['127.0.0.1', '::1']).toContain(host)
    expect(port).toBeGreaterThan(0)
    expect(port).not.toBe(3000)
  })

  it('reports the Unix socket run(options) bound, as the address a client connects to', async () => {
    const socket = join(mkdtempSync(join(tmpdir(), 'caffeine-bun-')), 'app.sock')

    const { origin, path } = await serve({}, { path: socket })

    expect(path).toBe(socket)
    expect(origin).toBe('')
  })

  it('serves TLS from the https section', async () => {
    const { origin } = await serve({ ...LOCAL, https: testTLS() })

    expect(origin.startsWith('https://127.0.0.1:')).toBe(true)

    const status = await new Promise<number>((resolve, reject) => {
      httpsGet(`${origin}/who`, { ca: testTLSCertificate(), servername: 'localhost' }, res => {
        res.resume()
        resolve(res.statusCode!)
      }).once('error', reject)
    })

    expect(status).toBe(200)
  })

  it('hands serverCallback the started Bun server before it reports where it listens', async () => {
    const ports: number[] = []

    const { origin } = await serve(LOCAL, {}, app => app.serverCallback((_, server) => void ports.push(server.port!)))

    expect(ports).toEqual([Number(new URL(origin).port)])
  })

  it('serves a listener on its own port, with the routes mounted on it alone', async () => {
    const { app, origin } = await serve(LOCAL, {}, app =>
      app.listener('admin', l =>
        l.server(() => LOCAL).mount(new Router('/admin').get('/').handler(() => ({ admin: true }))),
      ),
    )
    const admin = app.listeners.get('admin')!.address!.origin

    expect(admin.startsWith('http://127.0.0.1:')).toBe(true)
    expect(admin).not.toBe(origin)
    expect(await (await fetch(`${admin}/admin`)).json()).toEqual({ admin: true })
    expect((await fetch(`${origin}/admin`)).status).toBe(404)
  })

  it('fails start-up when a serverCallback throws, and stops the Bun server it was handed', async () => {
    const failure = new Error('callback failed')
    let port: number | undefined
    const app = application(LOCAL).serverCallback((_, server) => {
      port = server.port
      throw failure
    })
    apps.push(app)

    await expect(app.run()).rejects.toBe(failure)

    const reachable = await fetch(`http://127.0.0.1:${port}/who`).then(
      () => true,
      () => false,
    )
    expect(reachable).toBe(false)
  })

  it('reads a JSON body framed by Content-Length, and every request header by lower-case name', async () => {
    const { origin } = await serve(LOCAL)

    const res = await fetch(`${origin}/echo`, {
      method: 'POST',
      body: JSON.stringify({ text: 'test', num: 99 }),
      headers: { 'content-type': 'application/json', 'X-Trace': 'abc' },
    })

    expect(res.status).toBe(200)
    const echoed = (await res.json()) as { body: unknown; headers: Record<string, string> }
    expect(echoed.body).toEqual({ text: 'test', num: 99 })
    expect(echoed.headers['x-trace']).toBe('abc')
    expect(echoed.headers['content-type']).toBe('application/json')
    expect(echoed.headers.host).toBe(new URL(origin).host)
  })

  // A header record holds strings: a repeated header must not reach a route as a list.
  it('reads a repeated Set-Cookie request header as its last value', async () => {
    const { origin } = await serve(LOCAL)

    const echoed = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        `${origin}/echo`,
        { method: 'POST', headers: { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] } },
        res => {
          let text = ''
          res.on('data', chunk => (text += String(chunk)))
          res.once('end', () => resolve(text))
        },
      )
      req.once('error', reject)
      req.end('{}')
    })

    expect((JSON.parse(echoed) as { headers: Record<string, unknown> }).headers['set-cookie']).toBe('b=2')
  })

  it('reads a chunked body under bodyLimit whole', async () => {
    const { origin } = await serve({ ...LOCAL, bodyLimit: 1 * KiB })

    const res = await fetch(`${origin}/echo`, {
      method: 'POST',
      body: chunked('{"text":', '"chunked"}'),
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })

    expect(res.status).toBe(200)
    expect(((await res.json()) as { body: unknown }).body).toEqual({ text: 'chunked' })
  })

  it('refuses with 413 a body over bodyLimit that declares its length', async () => {
    const { origin } = await serve({ ...LOCAL, bodyLimit: 16 * Byte })

    const res = await fetch(`${origin}/echo`, {
      method: 'POST',
      body: JSON.stringify({ text: 'x'.repeat(20) }),
      headers: { 'content-type': 'application/json' },
    })

    expect(res.status).toBe(413)
  })

  it('refuses with 413 a chunked body over bodyLimit, counted as it streams', async () => {
    const { origin } = await serve({ ...LOCAL, bodyLimit: 16 * Byte })

    const res = await fetch(`${origin}/echo`, {
      method: 'POST',
      body: chunked('{"text":"', 'x'.repeat(20), '"}'),
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })

    expect(res.status).toBe(413)
  })

  it('answers a request in flight before it exits on SIGTERM', async () => {
    const { child, origin, line } = await spawnFixture(LOCAL)
    const held = fetch(`${origin}/hold`)
    await line(printed => printed.held === true)

    child.kill('SIGTERM')

    const res = await held
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ drained: true })
    expect(await exited(child)).toBe(0)
  }, 30_000)

  type Hook = { hook: string; path: string }

  // Records each hook that ends a request, and resolves `ended` on onRequestEnd.
  function hooks(events: Hook[], ended: () => void) {
    return (app: BunApplication) => {
      app
        .onResponse(ctx => void events.push({ hook: 'onResponse', path: ctx.req.path }))
        .onRequestAborted(ctx => void events.push({ hook: 'onRequestAborted', path: ctx.req.path }))
        .onRequestEnd(ctx => {
          events.push({ hook: 'onRequestEnd', path: ctx.req.path })
          ended()
        })
    }
  }

  it('runs onRequestAborted when the client leaves before the answer', async () => {
    const events: Hook[] = []
    const ended = Promise.withResolvers<void>()
    const waiting = Promise.withResolvers<void>()
    const { origin } = await serve(LOCAL, {}, app => {
      hooks(events, ended.resolve)(app)
      app.mount(
        new Router('/wait').get('/').handler(async ctx => {
          const left = new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }))
          waiting.resolve()
          await left
          return 'late'
        }),
      )
    })
    const client = new AbortController()
    const answer = fetch(`${origin}/wait`, { signal: client.signal }).catch(() => undefined)
    await waiting.promise

    client.abort()
    await answer
    await ended.promise

    expect(events).toEqual([
      { hook: 'onRequestAborted', path: '/wait' },
      { hook: 'onRequestEnd', path: '/wait' },
    ])
  })

  it('runs onRequestAborted when the client leaves mid-stream', async () => {
    const events: Hook[] = []
    const ended = Promise.withResolvers<void>()
    const { origin } = await serve(LOCAL, {}, app => {
      hooks(events, ended.resolve)(app)
      app.mount(
        new Router('/endless').get('/').handler(
          () =>
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array(16 * 1024))
              },
            }),
        ),
      )
    })
    const client = new AbortController()
    const res = await fetch(`${origin}/endless`, { signal: client.signal })
    await res.body!.getReader().read()

    client.abort()
    await ended.promise

    expect(events).toEqual([
      { hook: 'onRequestAborted', path: '/endless' },
      { hook: 'onRequestEnd', path: '/endless' },
    ])
  })

  it('answers 500 through onError for a stream that fails before its first chunk', async () => {
    const failure = new Error('the source failed')
    const seen: (Error & { code?: string })[] = []
    const { origin } = await serve(LOCAL, {}, app => {
      const routes = new Router('/failing')
      routes.get('/file').handler(() => createReadStream(fileURLToPath(new URL('./no-such-file', import.meta.url))))
      routes.get('/web').handler(
        () =>
          new ReadableStream<Uint8Array>({
            pull() {
              throw failure
            },
          }),
      )
      app.onError((_ctx, err) => void seen.push(err)).mount(routes)
    })

    expect((await fetch(`${origin}/failing/file`)).status).toBe(500)
    expect((await fetch(`${origin}/failing/web`)).status).toBe(500)
    expect(seen.length).toBe(2)
    expect(seen[0]!.code).toBe('ENOENT')
    expect(seen[1]).toBe(failure)
  })

  // `pipe` and `data` events, with no `read()` and no async iterator.
  it('sends a Node stream of the old kind', async () => {
    const { origin } = await serve(LOCAL, {}, app => {
      app.mount(
        new Router('/old').get('/').handler(() => {
          const source = new Stream()
          setImmediate(() => {
            source.emit('data', 'a')
            source.emit('data', 'b')
            source.emit('end')
          })
          return source
        }),
      )
    })

    const res = await fetch(`${origin}/old`)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ab')
  })

  it('aborts ctx.signal with the failure of a streamed answer that fails part-way', async () => {
    const failure = new Error('the source failed')
    const reason = Promise.withResolvers<unknown>()
    const held = Promise.withResolvers<void>()
    let pulled = false
    const { origin } = await serve(LOCAL, {}, app => {
      app
        .onRequestEnd(ctx => reason.resolve(ctx.signal.reason))
        .mount(
          new Router('/broken').get('/').handler(
            () =>
              new ReadableStream<Uint8Array>({
                async pull(controller) {
                  if (pulled) {
                    await held.promise
                    throw failure
                  }
                  pulled = true
                  controller.enqueue(new Uint8Array(16 * 1024))
                },
              }),
          ),
        )
    })

    const reader = (await fetch(`${origin}/broken`)).body!.getReader()
    expect((await reader.read()).done).toBe(false)
    held.resolve()

    await expect(reader.read()).rejects.toThrow()
    expect(await reason.promise).toBe(failure)
  })

  it('logs the failure of a web stream whose cancel fails once its client leaves', async () => {
    const failure = new Error('the cursor would not close')
    const logged = Promise.withResolvers<void>()
    let failures = 0
    const { origin } = await serve(LOCAL, {}, app => {
      app
        .logger(b =>
          b.use({
            ...newNoopLogger(),
            error: (fields: unknown) => {
              if ((fields as { err?: unknown }).err === failure) {
                failures++
                logged.resolve()
              }
            },
          }),
        )
        .mount(
          new Router('/endless').get('/').handler(
            () =>
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(new Uint8Array(16 * 1024))
                },
                cancel() {
                  throw failure
                },
              }),
          ),
        )
    })
    const client = new AbortController()
    const res = await fetch(`${origin}/endless`, { signal: client.signal })
    await res.body!.getReader().read()

    client.abort()
    await logged.promise

    expect(failures).toBe(1)
  })

  // An idle keep-alive connection must not hold the exit until Bun's 72 s idle cut, past this test's budget.
  it('exits on SIGTERM with an idle keep-alive connection open', async () => {
    const { child, origin } = await spawnFixture(LOCAL)
    const agent = new Agent({ keepAlive: true })

    try {
      const status = await new Promise<number>((resolve, reject) => {
        httpGet(`${origin}/who`, { agent }, res => {
          res.resume()
          res.once('end', () => resolve(res.statusCode!))
        }).once('error', reject)
      })
      expect(status).toBe(200)
      expect(Object.values(agent.freeSockets).flat()).toHaveLength(1)

      child.kill('SIGTERM')

      expect(await exited(child)).toBe(0)
    } finally {
      agent.destroy()
    }
  }, 30_000)

  it('serves HTTP/2 to a client that opens with the preface, and HTTP/1.1 beside it, with http2: true', async () => {
    const { origin } = await serve({ ...LOCAL, http2: true })

    const h2 = await getHTTP2(origin, '/who')
    const h1 = await fetch(`${origin}/who`)

    expect(h2.status).toBe(200)
    expect(JSON.parse(h2.body)).toEqual(WHO)
    expect(h1.status).toBe(200)
    expect(await h1.json()).toEqual(WHO)
  })

  it('serves HTTP/2 with http2: true and http1: false', async () => {
    const { origin } = await serve({ ...LOCAL, http2: true, http1: false })

    const h2 = await getHTTP2(origin, '/who')

    expect(h2.status).toBe(200)
    expect(JSON.parse(h2.body)).toEqual(WHO)
  })

  it('never answers an HTTP/1.1 client from a route with http2: true and http1: false', async () => {
    const { origin } = await serve({ ...LOCAL, http2: true, http1: false })

    const outcome = await fetch(`${origin}/who`).then(
      async res => `${res.status} ${await res.text()}`,
      () => 'refused',
    )

    // Refused, as RFC 9113 §3.3 has it, or Bun's empty 505 (H2-BUN-05).
    expect(['refused', '505 ']).toContain(outcome)
  })

  // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-05 (an HTTP/1.1 505). A release that fixes it turns this red: drop
  // the flag then.
  it.failing('refuses an HTTP/1.1 client with http2: true and http1: false as a connection error', async () => {
    const { origin } = await serve({ ...LOCAL, http2: true, http1: false })

    await expect(fetch(`${origin}/who`)).rejects.toBeInstanceOf(Error)
  })
})
