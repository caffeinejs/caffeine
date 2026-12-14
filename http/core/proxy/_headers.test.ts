import { request as httpRequest, type IncomingHttpHeaders, type RequestListener } from 'node:http'

import { describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'

import { createWebApplication } from '../../application.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { appendVary } from '../../vary.js'
import { cors } from '../cors/cors.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { finishHeaders } from './_headers.js'
import type { ForwardOptions, ProxyOptions } from './options.js'
import { createProxy, type ReverseProxy } from './proxy.js'
import { startUpstream, type Upstream } from './proxy.testkit.js'
import type { ProxyHeaders } from './transport.js'

const LISTEN = { host: '127.0.0.1', port: 0 }
// What the application sees of the client: these tests connect from the loopback address they listen on.
const PEER = '127.0.0.1'

/** Answers once the request has been read to its end. */
const ok: RequestListener = (req, res) => {
  req.on('end', () => res.end('ok'))
}

interface Started {
  readonly upstream: Upstream
  /** The `host` an upstream request names the upstream by. */
  readonly upstreamHost: string
  readonly proxy: ReverseProxy
}

/** An upstream and a proxy to it, both closed when the test ends. */
async function start(handler: RequestListener = ok, options: Omit<ProxyOptions, 'upstream'> = {}): Promise<Started> {
  const upstream = await startUpstream(handler)
  onTestFinished(() => upstream.close())
  const proxy = createProxy({ upstream: upstream.origin, ...options })
  onTestFinished(() => proxy.close())
  return { upstream, upstreamHost: new URL(upstream.origin).host, proxy }
}

/** Where a request can be sent to: `GET /x`, `POST /x` read as a stream, and `GET /schema`, whose headers a schema converts. */
function routes(proxy: ReverseProxy, call: ForwardOptions = {}) {
  return new Router('/')
    .get('/x', () => proxy.forward(call))
    .post('/x')
    .body('stream')
    .handler(() => proxy.forward(call))
    .get('/schema')
    .schema({ headers: z.object({ 'x-tag': z.string().transform(value => value.toUpperCase()) }) })
    .handler(() => proxy.forward(call))
}

/** Runs `app` until the test ends, and returns its origin. */
async function run(app: {
  run(): Promise<unknown>
  close(): Promise<unknown>
  readonly address?: { readonly origin: string } | undefined
}): Promise<string> {
  onTestFinished(async () => {
    await app.close()
  })
  await app.run()
  return app.address!.origin
}

/** The application with `routes`, over the loopback address. */
function serve(
  proxy: ReverseProxy,
  call?: ForwardOptions,
  settings: { trustProxy?: boolean | string } = {},
): Promise<string> {
  return run(
    createWebApplication({ adapter: adapter() })
      .server(() => ({ listen: LISTEN, ...settings }))
      .mount(routes(proxy, call)),
  )
}

async function get(origin: string, path: string, headers: Record<string, string> = {}): Promise<Response> {
  const response = await fetch(`${origin}${path}`, { headers })
  await response.arrayBuffer()
  return response
}

interface RawAnswer {
  readonly status: number
  readonly headers: IncomingHttpHeaders
}

/** A request over `node:http`, which sends the fields as written: `fetch` refuses `connection`, `te` and `host`. */
function raw(
  origin: string,
  init: { method?: string; path?: string; headers: Record<string, string | string[]>; body?: string },
): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      `${origin}${init.path ?? '/x'}`,
      { method: init.method ?? 'GET', headers: init.headers, agent: false },
      response => {
        response.resume()
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers }))
        response.on('error', reject)
      },
    )
    request.on('error', reject)
    request.end(init.body)
  })
}

/** The values of the lines `rawHeaders` holds under `name`, as the upstream read them. */
function lines(rawHeaders: readonly string[], name: string): string[] {
  const found: string[] = []
  for (let at = 0; at < rawHeaders.length; at += 2) {
    if (rawHeaders[at]!.toLowerCase() === name) {
      found.push(rawHeaders[at + 1]!)
    }
  }
  return found
}

function names(rawHeaders: readonly string[]): string[] {
  return rawHeaders.filter((_value, at) => at % 2 === 0)
}

describe('finishHeaders', () => {
  const url = new URL('http://upstream.internal:8080/x')

  it('lower-cases every name', () => {
    expect(finishHeaders({ 'X-Custom': 'a', 'Content-Type': 'text/plain', HOST: 'h.example' }, undefined, url)).toEqual(
      {
        'x-custom': 'a',
        'content-type': 'text/plain',
        host: 'h.example',
      },
    )
  })

  it('drops the fields that describe a connection, and the ones its connection field lists', () => {
    const finished = finishHeaders(
      {
        Connection: 'X-Drop, close',
        'x-drop': '1',
        'x-keep': '2',
        'keep-alive': 'timeout=5',
        'transfer-encoding': 'chunked',
        te: 'trailers',
        upgrade: 'h2c',
        host: 'h.example',
      },
      undefined,
      url,
    )

    expect(finished).toEqual({ 'x-keep': '2', host: 'h.example' })
  })

  it('reads a connection field that is a list as the fields of every entry', () => {
    expect(
      finishHeaders({ connection: ['x-a', 'x-b'], 'x-a': '1', 'x-b': '2', 'x-c': '3', host: 'h' }, undefined, url),
    ).toEqual({
      'x-c': '3',
      host: 'h',
    })
  })

  it.each([
    [0, '0'],
    [5, '5'],
  ])('writes the length of the body that is sent, %s, over any content-length that was there', (length, written) => {
    const finished = finishHeaders({ 'Content-Length': '999', host: 'h' }, length, url)

    expect(finished['content-length']).toBe(written)
    expect(Object.keys(finished).filter(name => name === 'content-length')).toHaveLength(1)
  })

  it('writes no content-length for a body of unknown length, and drops one that was there', () => {
    expect(finishHeaders({ 'Content-Length': '999', host: 'h' }, undefined, url)).toEqual({ host: 'h' })
  })

  it('keeps a host that is text', () => {
    expect(finishHeaders({ Host: 'client.example' }, undefined, url).host).toBe('client.example')
  })

  it.each<[string, ProxyHeaders]>([
    ['no host', { 'x-a': '1' }],
    ['an empty host', { host: '' }],
    ['a host that is a list', { host: ['a.example', 'b.example'] }],
  ])('writes the host of the URL for %s', (_name, headers) => {
    expect(finishHeaders(headers, undefined, url).host).toBe('upstream.internal:8080')
  })

  it('leaves out a field a hook set to undefined', () => {
    const finished = finishHeaders({ 'x-a': undefined as unknown as string, 'x-b': '1' }, undefined, url)

    expect(Object.keys(finished).sort()).toEqual(['host', 'x-b'])
  })

  it('returns an object with no prototype', () => {
    expect(Object.getPrototypeOf(finishHeaders({ 'x-a': '1' }, undefined, url))).toBe(null)
  })
})

describe('the headers of a forwarded request', () => {
  describe('what the client says of its connection', () => {
    // The client's list is dropped before the proxy writes its own fields, so it can name none of them.
    it.each(['replace', 'append'] as const)(
      'is not able to remove what the proxy adds, by listing it in Connection, with forwarded: %s',
      async forwarded => {
        const { upstream, proxy } = await start(ok, { forwarded })
        const origin = await serve(proxy)

        const answer = await raw(origin, {
          headers: {
            connection: 'x-forwarded-for, via, x-custom',
            'x-forwarded-for': '6.6.6.6',
            via: '1.0 fred',
            'x-custom': 'secret',
          },
        })

        expect(answer.status).toBe(200)
        const sent = upstream.requests[0]!
        expect(sent.headers['x-forwarded-for']).toBe(PEER)
        expect(sent.headers.via).toBe('1.1 caffeine')
        expect(sent.headers['x-custom']).toBe(undefined)
      },
    )

    it('passes on no te, no proxy-authorization and no expect, and names the upstream as the host', async () => {
      const { upstream, upstreamHost, proxy } = await start()
      const origin = await serve(proxy)

      const answer = await raw(origin, {
        method: 'POST',
        headers: {
          host: 'client.example',
          te: 'trailers',
          expect: '100-continue',
          'proxy-authorization': 'Basic Y2xpZW50',
          authorization: 'Bearer kept',
          'x-kept': 'yes',
          // Sent with an Expect field, the request is written before its length is known.
          'content-length': '1',
        },
        body: 'x',
      })

      expect(answer.status).toBe(200)
      const sent = upstream.requests[0]!
      expect(sent.headers.te).toBe(undefined)
      expect(sent.headers.expect).toBe(undefined)
      expect(sent.headers['proxy-authorization']).toBe(undefined)
      expect(sent.headers.host).toBe(upstreamHost)
      expect(sent.headers.authorization).toBe('Bearer kept')
      expect(sent.headers['x-kept']).toBe('yes')
      expect(sent.headers['content-length']).toBe('1')
      expect(sent.body.toString()).toBe('x')
    })
  })

  describe('the host', () => {
    it('is the upstream by default, and the client is named in x-forwarded-host', async () => {
      const { upstream, upstreamHost, proxy } = await start()
      const origin = await serve(proxy)

      await raw(origin, { headers: { host: 'client.example' } })

      expect(upstream.requests[0]!.headers.host).toBe(upstreamHost)
      expect(upstream.requests[0]!.headers['x-forwarded-host']).toBe('client.example')
    })

    it('is the one the client sent with preserveHost', async () => {
      const { upstream, proxy } = await start(ok, { preserveHost: true })
      const origin = await serve(proxy)

      await raw(origin, { headers: { host: 'client.example' } })

      expect(upstream.requests[0]!.headers.host).toBe('client.example')
      expect(upstream.requests[0]!.headers['x-forwarded-host']).toBe('client.example')
    })
  })

  describe('via', () => {
    it('names this proxy, with the version the client spoke', async () => {
      const { upstream, proxy } = await start()
      const origin = await serve(proxy)

      await get(origin, '/x')

      expect(upstream.requests[0]!.headers.via).toBe('1.1 caffeine')
    })

    it('names the pseudonym it was given', async () => {
      const { upstream, proxy } = await start(ok, { via: 'edge' })
      const origin = await serve(proxy)

      await get(origin, '/x')

      expect(upstream.requests[0]!.headers.via).toBe('1.1 edge')
    })

    it('is appended to the one the client sent', async () => {
      const { upstream, proxy } = await start()
      const origin = await serve(proxy)

      await get(origin, '/x', { via: '1.0 fred' })

      expect(upstream.requests[0]!.headers.via).toBe('1.0 fred, 1.1 caffeine')
    })

    it('is left out with via: false, and the client keeps its own', async () => {
      const { upstream, proxy } = await start(ok, { via: false })
      const origin = await serve(proxy)

      await get(origin, '/x')
      await get(origin, '/x', { via: '1.0 fred' })

      expect(upstream.requests.map(sent => sent.headers.via)).toEqual([undefined, '1.0 fred'])
    })
  })

  describe('the forwarding headers', () => {
    const forged = {
      'x-forwarded-for': '6.6.6.6',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'https',
      'x-forwarded-port': '1',
      'x-forwarded-prefix': '/evil',
      forwarded: 'for=6.6.6.6;host=evil.example;proto=https',
      'x-real-ip': '6.6.6.6',
    }

    it.each(['replace', 'append'] as const)(
      'replaces what the client claims, with forwarded: %s and a peer the server does not trust',
      async forwarded => {
        const { upstream, proxy } = await start(ok, { forwarded })
        const origin = await serve(proxy)

        await get(origin, '/x', forged)

        const { headers } = upstream.requests[0]!
        expect(headers['x-forwarded-for']).toBe(PEER)
        expect(headers['x-forwarded-host']).toBe(new URL(origin).host)
        expect(headers['x-forwarded-proto']).toBe('http')
        expect(headers['x-forwarded-port']).toBe(undefined)
        expect(headers['x-forwarded-prefix']).toBe(undefined)
        expect(headers.forwarded).toBe(undefined)
        expect(headers['x-real-ip']).toBe(undefined)
      },
    )

    it('replaces what the client claims, with forwarded: append and a peer the server trusts by another address', async () => {
      const { upstream, proxy } = await start(ok, { forwarded: 'append' })
      const origin = await serve(proxy, undefined, { trustProxy: '10.0.0.1' })

      await get(origin, '/x', forged)

      expect(upstream.requests[0]!.headers['x-forwarded-for']).toBe(PEER)
      expect(upstream.requests[0]!.headers['x-forwarded-host']).toBe(new URL(origin).host)
    })

    it('replaces the chain of a trusted peer when the mode is replace', async () => {
      const { upstream, proxy } = await start(ok, { forwarded: 'replace' })
      const origin = await serve(proxy, undefined, { trustProxy: true })

      await get(origin, '/x', { ...forged, 'x-forwarded-host': 'public.example' })

      const { headers } = upstream.requests[0]!
      expect(headers['x-forwarded-for']).toBe(PEER)
      // What the server itself believes of the request, on the word of the peer it trusts.
      expect(headers['x-forwarded-host']).toBe('public.example')
      expect(headers['x-forwarded-proto']).toBe('https')
      expect(headers.forwarded).toBe(undefined)
    })

    it('keeps the chain of a trusted peer, and adds the peer, when the mode is append', async () => {
      const { upstream, proxy } = await start(ok, { forwarded: 'append' })
      const origin = await serve(proxy, undefined, { trustProxy: true })

      await get(origin, '/x', {
        'x-forwarded-for': '203.0.113.9, 198.51.100.7',
        'x-forwarded-host': 'public.example',
        'x-forwarded-proto': 'https',
      })

      const { headers } = upstream.requests[0]!
      expect(headers['x-forwarded-for']).toBe(`203.0.113.9, 198.51.100.7, ${PEER}`)
      expect(headers['x-forwarded-host']).toBe('public.example')
      expect(headers['x-forwarded-proto']).toBe('https')
    })

    it('writes the host and the protocol of a trusted peer that sent none, when the mode is append', async () => {
      const { upstream, proxy } = await start(ok, { forwarded: 'append' })
      const origin = await serve(proxy, undefined, { trustProxy: true })

      await get(origin, '/x')

      const { headers } = upstream.requests[0]!
      expect(headers['x-forwarded-for']).toBe(PEER)
      expect(headers['x-forwarded-host']).toBe(new URL(origin).host)
      expect(headers['x-forwarded-proto']).toBe('http')
    })

    it('leaves what the client sent, and adds nothing, with forwarded: false', async () => {
      const { upstream, proxy } = await start(ok, { forwarded: false })
      const origin = await serve(proxy)

      await get(origin, '/x', forged)
      await get(origin, '/x')

      const [claimed, bare] = upstream.requests.map(sent => sent.headers)
      expect(claimed).toMatchObject(forged)
      expect(bare!['x-forwarded-for']).toBe(undefined)
      expect(bare!['x-forwarded-host']).toBe(undefined)
      expect(bare!['x-forwarded-proto']).toBe(undefined)
    })
  })

  describe('the values', () => {
    it('are the ones the client sent, not what a header schema of the route made of them', async () => {
      const { upstream, proxy } = await start()
      const origin = await serve(proxy)

      const response = await get(origin, '/schema', { 'x-tag': 'abc', 'x-other': 'kept' })

      expect(response.status).toBe(200)
      expect(upstream.requests[0]!.headers['x-tag']).toBe('abc')
      expect(upstream.requests[0]!.headers['x-other']).toBe('kept')
    })
  })

  describe('the headers of the call', () => {
    it('add, replace and remove, whatever the case of their names', async () => {
      const { upstream, proxy } = await start()
      const origin = await serve(proxy, {
        headers: { 'X-Added': 'a', 'x-keep': 'replaced', 'x-remove': undefined, 'X-Forwarded-For': undefined },
      })

      await get(origin, '/x', { 'x-keep': 'client', 'x-remove': 'client', 'x-untouched': 'client' })

      const { headers } = upstream.requests[0]!
      expect(headers['x-added']).toBe('a')
      expect(headers['x-keep']).toBe('replaced')
      expect(headers['x-remove']).toBe(undefined)
      expect(headers['x-forwarded-for']).toBe(undefined)
      expect(headers['x-untouched']).toBe('client')
    })

    it('go out as one line for each value of a list', async () => {
      const { upstream, proxy } = await start()
      const origin = await serve(proxy, { headers: { 'x-list': ['1', '2'] } })

      await get(origin, '/x')

      expect(lines(upstream.requests[0]!.rawHeaders, 'x-list')).toEqual(['1', '2'])
    })
  })

  describe('rewriteRequestHeaders', () => {
    it('runs after the proxy and the call, and what it returns is what goes out', async () => {
      let seen: ProxyHeaders = {}
      const { upstream, upstreamHost, proxy } = await start(ok, {
        rewriteRequestHeaders: headers => {
          seen = { ...headers }
          const rest = { ...headers }
          delete rest['x-removed']
          return {
            ...rest,
            'X-Order': `hook after ${rest['x-order'] as string}`,
            'X-Late': 'late',
            'X-List': ['a', 'b'],
            'X-Mixed': 'listed',
            'Content-Length': '999',
            Connection: 'x-mixed',
            Host: '',
          }
        },
      })
      const origin = await serve(proxy, { headers: { 'x-order': 'call', 'x-removed': '1' } })

      await get(origin, '/x')

      expect(seen.via).toBe('1.1 caffeine')
      expect(seen['x-forwarded-for']).toBe(PEER)
      expect(seen['x-order']).toBe('call')
      expect(seen.host).toBe(upstreamHost)
      expect(seen['x-removed']).toBe('1')

      const sent = upstream.requests[0]!
      expect(sent.headers['x-order']).toBe('hook after call')
      expect(sent.headers['x-removed']).toBe(undefined)
      expect(sent.headers['x-mixed']).toBe(undefined)
      expect(sent.headers['content-length']).toBe(undefined)
      expect(sent.headers.host).toBe(upstreamHost)
      expect(names(sent.rawHeaders)).toContain('x-late')
      expect(names(sent.rawHeaders)).not.toContain('X-Late')
      expect(lines(sent.rawHeaders, 'x-list')).toEqual(['a', 'b'])
    })
  })

  describe('the answer', () => {
    it('keeps two Set-Cookie fields apart, and merges Vary with what the handler already wrote', async () => {
      const { proxy } = await start((req, res) => {
        req.on('end', () => {
          res.setHeader('set-cookie', ['a=1; Path=/', 'b=2; Path=/'])
          res.setHeader('vary', 'Accept-Encoding, Origin')
          res.end('ok')
        })
      })
      const origin = await run(
        createWebApplication({ adapter: adapter() })
          .server(() => ({ listen: LISTEN }))
          .mount(
            new Router('/').get('/x', ctx => {
              appendVary(ctx, ['Cookie', 'origin'])
              return proxy.forward()
            }),
          ),
      )

      const response = await get(origin, '/x')

      expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
      expect(response.headers.get('vary')).toBe('Cookie, origin, Accept-Encoding')
    })

    it('leaves out the fields the upstream described its connection by, and those its Connection lists', async () => {
      const { proxy } = await start((req, res) => {
        req.on('end', () => {
          res.setHeader('connection', 'x-secret')
          res.setHeader('x-secret', 'hop')
          res.setHeader('proxy-authenticate', 'Basic')
          res.setHeader('x-plain', 'end-to-end')
          res.end('ok')
        })
      })
      const origin = await serve(proxy)

      const response = await get(origin, '/x')

      expect(response.headers.get('x-secret')).toBe(null)
      expect(response.headers.get('proxy-authenticate')).toBe(null)
      expect(response.headers.get('x-plain')).toBe('end-to-end')
    })
  })

  describe('the CORS headers of the upstream', () => {
    const upstreamCORS: RequestListener = (req, res) => {
      req.on('end', () => {
        res.setHeader('access-control-allow-origin', 'https://upstream.example')
        res.setHeader('access-control-expose-headers', 'x-upstream')
        res.setHeader('x-plain', 'end-to-end')
        res.end('ok')
      })
    }
    const APP = 'https://app.example'

    async function serveWithCORS(): Promise<string> {
      const { proxy } = await start(upstreamCORS)
      return run(
        createWebApplication({ adapter: adapter() })
          .server(() => ({ listen: LISTEN }))
          .use(cors(policy => policy.origins(APP)))
          .mount(
            new Router('/covered').get('/', () => proxy.forward({ path: '/' })),
            new Router('/off')
              .config({ cors: false })
              .get('/')
              .handler(() => proxy.forward({ path: '/' })),
          ),
      )
    }

    it('are dropped where cors() answers: the policy alone says who may read the answer', async () => {
      const origin = await serveWithCORS()

      const response = await get(origin, '/covered/', { origin: APP })

      expect(response.headers.get('access-control-allow-origin')).toBe(APP)
      expect(response.headers.get('access-control-expose-headers')).toBe(null)
      expect(response.headers.get('x-plain')).toBe('end-to-end')
    })

    it('pass on a route with cors turned off', async () => {
      const origin = await serveWithCORS()

      const response = await get(origin, '/off/', { origin: APP })

      expect(response.headers.get('access-control-allow-origin')).toBe('https://upstream.example')
      expect(response.headers.get('access-control-expose-headers')).toBe('x-upstream')
      expect(response.headers.get('x-plain')).toBe('end-to-end')
    })

    it('pass where no cors() is installed', async () => {
      const { proxy } = await start(upstreamCORS)
      const origin = await serve(proxy)

      const response = await get(origin, '/x', { origin: APP })

      expect(response.headers.get('access-control-allow-origin')).toBe('https://upstream.example')
      expect(response.headers.get('access-control-expose-headers')).toBe('x-upstream')
    })
  })
})

describe('the forwarding headers of a client whose address the runtime does not tell', () => {
  it.each(['replace', 'append'] as const)('leave x-forwarded-for out, with forwarded: %s', async forwarded => {
    const { upstream, proxy } = await start(ok, { forwarded })
    // With no adapter, the application is handed a request with no socket behind it.
    const app = createWebApplication()
      .server(() => ({ trustProxy: true }))
      .mount(routes(proxy))
    onTestFinished(() => app.close())
    await app.bootstrap()

    const response = await app.fetch(new Request('http://client.example/x'))

    expect(await response.text()).toBe('ok')
    const { headers } = upstream.requests[0]!
    expect(headers).not.toHaveProperty('x-forwarded-for')
    expect(headers['x-forwarded-host']).toBe('client.example')
    expect(headers['x-forwarded-proto']).toBe('http')
  })
})
