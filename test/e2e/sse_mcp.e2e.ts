import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Gate } from './internal/gate.js'
import {
  countMessages,
  Finished,
  LEGACY_VERSION,
  type MCPFixture,
  MODERN_VERSION,
  PROTOCOL_VERSION_KEY,
  SUBSCRIPTION_ID_KEY,
} from './internal/mcp_fixture.js'
import { startLegacyMCP } from './internal/mcp_legacy.js'
import { startModernMCP } from './internal/mcp_modern.js'
import { type EventStream, openEventStream, type StreamItem } from './internal/sse_client.js'

/**
 * MCP over Streamable HTTP on Caffeine routes, revisions 2025-11-25 and 2026-07-28, driven by the official client and
 * by hand. Caffeine ships no MCP code: the fixtures are what an application would write with `SSE()` and a fan-out over `node:events`.
 * No external system, so this spec never skips.
 */

type VersionNegotiation = NonNullable<ConstructorParameters<typeof Client>[1]>['versionNegotiation']

const clients: Client[] = []
const fixtures: MCPFixture[] = []

async function connect(
  fixture: MCPFixture,
  versionNegotiation?: VersionNegotiation,
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const client = new Client({ name: 'caffeine-e2e', version: '1.0.0' }, { versionNegotiation })
  clients.push(client)
  const transport = new StreamableHTTPClientTransport(new URL(fixture.url))
  await client.connect(transport)
  return { client, transport }
}

async function start(kind: 'legacy' | 'modern'): Promise<MCPFixture> {
  const fixture = kind === 'legacy' ? await startLegacyMCP() : await startModernMCP()
  fixtures.push(fixture)
  return fixture
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close()
  }
  for (const fixture of fixtures.splice(0)) {
    await fixture.close()
  }
})

function textOf(result: { content: unknown }): unknown {
  return (result.content as { text?: unknown }[])[0]?.text
}

/** The next item that is not a comment: comments are keep-alive, and this reads what the server meant to send. */
async function nextItem(stream: EventStream): Promise<StreamItem | undefined> {
  for (;;) {
    const item = await stream.next()
    if (item?.kind !== 'comment') {
      return item
    }
  }
}

/** Every event left in `stream`, to its end. */
async function rest(stream: EventStream): Promise<{ id: string | undefined; data: unknown }[]> {
  const events: { id: string | undefined; data: unknown }[] = []
  for (;;) {
    const event = await stream.nextEvent()
    if (event === undefined) {
      return events
    }
    events.push({ id: event.id, data: event.data === '' ? '' : JSON.parse(event.data) })
  }
}

const JSON_BODY = { 'content-type': 'application/json' }

function progress(n: number): unknown {
  return { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'p', progress: n, total: 3 } }
}

describe('MCP fixtures', () => {
  it("keeps each count call's finish its own when calls overlap", async () => {
    const finished = new Finished()
    const first = finished.start()
    const second = finished.start()
    const waiting = finished.promise
    let resolved = false
    void waiting.then(() => (resolved = true))

    first()
    await new Promise(resolve => setImmediate(resolve))
    expect(resolved).toBe(false)

    second()
    await expect(waiting).resolves.toBeUndefined()
  })

  it('stops a count without its result once its signal aborts after the last progress', async () => {
    const work = new AbortController()
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'count' } } as const
    const messages = countMessages(call, new Gate(), work.signal)
    for (let n = 1; n <= 3; n++) {
      expect((await messages.next()).done).toBe(false)
    }

    work.abort()

    expect(await messages.next()).toEqual({ done: true, value: undefined })
  })
})

describe('MCP 2025-11-25 with the SDK client', () => {
  let fixture: MCPFixture
  beforeEach(async () => {
    fixture = await start('legacy')
  })

  it('connects, lists tools and calls one answered as JSON', async () => {
    const { client } = await connect(fixture)

    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name)).toEqual(['echo', 'count'])
    expect(textOf(await client.callTool({ name: 'echo', arguments: { text: 'hi' } }))).toBe('hi')
  })

  it("receives a tool's progress over the response stream, then its result", async () => {
    const { client } = await connect(fixture)
    const seen: number[] = []

    const result = await client.callTool(
      { name: 'count', arguments: { gated: true } },
      {
        onprogress: ({ progress: value }) => {
          seen.push(value)
          fixture.gate.open()
        },
      },
    )

    expect(seen).toEqual([1, 2, 3])
    expect(textOf(result)).toBe('3')
  })

  it('receives a server notification on the GET stream', async () => {
    const { client } = await connect(fixture)
    const changed = Promise.withResolvers<void>()
    client.setNotificationHandler('notifications/tools/list_changed', () => changed.resolve())

    await fixture.listening(1)
    fixture.addTool('late')

    await expect(changed.promise).resolves.toBeUndefined()
  })

  it('ends the session on close', async () => {
    const { transport } = await connect(fixture)
    expect(fixture.sessions).toBe(1)

    await transport.terminateSession()

    expect(fixture.sessions).toBe(0)
  })
})

describe('MCP 2025-11-25 by hand', () => {
  let fixture: MCPFixture
  beforeEach(async () => {
    fixture = await start('legacy')
  })

  async function initialize(origin?: string): Promise<{ status: number; session: string | null }> {
    const res = await fetch(fixture.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(origin === undefined ? {} : { origin }),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LEGACY_VERSION,
          capabilities: {},
          clientInfo: { name: 'by-hand', version: '1.0.0' },
        },
      }),
    })
    await res.body?.cancel()
    return { status: res.status, session: res.headers.get('mcp-session-id') }
  }

  // No content type: a GET and a DELETE carry no body. A POST adds it.
  function headers(session: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
    return {
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': LEGACY_VERSION,
      ...(session === undefined ? {} : { 'mcp-session-id': session }),
      ...extra,
    }
  }

  function count(session: string, id: number, args: Record<string, unknown> = {}): EventStream {
    return openEventStream(fixture.url, {
      method: 'POST',
      headers: headers(session, JSON_BODY),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'count', arguments: args, _meta: { progressToken: 'p' } },
      }),
    })
  }

  function resume(session: string, lastID: string): EventStream {
    return openEventStream(fixture.url, { headers: headers(session, { 'last-event-id': lastID }) })
  }

  function standalone(session: string): EventStream {
    return openEventStream(fixture.url, { headers: headers(session) })
  }

  async function sessionID(): Promise<string> {
    const { session } = await initialize()
    if (session === null) {
      throw new Error('initialize answered no session id')
    }
    return session
  }

  // The first half of a resumed call: the server ends the stream after the first progress message.
  async function disconnectedCall(session: string): Promise<StreamItem[]> {
    const stream = count(session, 2, { gated: true, disconnect: true })
    const items: StreamItem[] = []
    for (let item = await nextItem(stream); item !== undefined; item = await nextItem(stream)) {
      items.push(item)
    }
    return items
  }

  it('primes a response stream with an id and empty data', async () => {
    const session = await sessionID()
    const stream = count(session, 2)

    expect(await stream.nextEvent()).toEqual({ kind: 'event', id: 's1:0', event: undefined, data: '' })
    stream.close()
  })

  it('resumes a call the server disconnected, on a GET with Last-Event-ID', async () => {
    const session = await sessionID()

    expect(await disconnectedCall(session)).toEqual([
      { kind: 'event', id: 's1:0', event: undefined, data: '' },
      { kind: 'retry', value: 10 },
      { kind: 'event', id: 's1:1', event: undefined, data: JSON.stringify(progress(1)) },
    ])

    // The response let go before the result: the call's work goes on, for the client to resume.
    await fixture.cancelled
    const resumed = resume(session, 's1:1')
    fixture.gate.open()
    fixture.gate.open()

    expect(await rest(resumed)).toEqual([
      { id: 's1:2', data: progress(2) },
      { id: 's1:3', data: progress(3) },
      {
        id: 's1:4',
        data: { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '3' }], isError: false } },
      },
    ])
  })

  it('sends a result that arrived while the reader was behind', async () => {
    const session = await sessionID()
    const stream = count(session, 2)

    await fixture.finished

    expect(await rest(stream)).toEqual([
      { id: 's1:0', data: '' },
      { id: 's1:1', data: progress(1) },
      { id: 's1:2', data: progress(2) },
      { id: 's1:3', data: progress(3) },
      {
        id: 's1:4',
        data: { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '3' }], isError: false } },
      },
    ])
  })

  it("never replays another stream's messages", async () => {
    const session = await sessionID()
    await disconnectedCall(session)
    const second = await rest(count(session, 3))
    expect(second.map(event => event.id)).toEqual(['s2:0', 's2:1', 's2:2', 's2:3', 's2:4'])

    const resumed = resume(session, 's1:1')
    fixture.gate.open()
    fixture.gate.open()

    expect((await rest(resumed)).map(event => event.id)).toEqual(['s1:2', 's1:3', 's1:4'])
  })

  it('gives every event of a session a distinct id', async () => {
    const session = await sessionID()
    const ids: (string | undefined)[] = []

    const first = standalone(session)
    ids.push((await first.nextEvent())?.id)
    fixture.addTool('late')
    ids.push((await first.nextEvent())?.id)
    first.close()

    // The server lets the first stream go once it sees its client leave: until then a second one is refused.
    const second = await vi.waitFor(async () => {
      const stream = standalone(session)
      const res = await stream.response
      if (res.status !== 200) {
        stream.close()
        throw new Error(`The second standalone stream answered ${res.status}`)
      }
      return stream
    })
    ids.push((await second.nextEvent())?.id)
    second.close()

    for (const event of [...(await rest(count(session, 2))), ...(await rest(count(session, 3)))]) {
      ids.push(event.id)
    }

    expect(ids).toEqual([
      'n:1',
      'n:2',
      'n:3',
      's1:0',
      's1:1',
      's1:2',
      's1:3',
      's1:4',
      's2:0',
      's2:1',
      's2:2',
      's2:3',
      's2:4',
    ])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('answers 400 without a session id, 404 for an ended one, 409 for a second standalone stream, 403 for a foreign Origin, 400 for an unknown protocol version', async () => {
    const list = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' })

    const anonymous = await fetch(fixture.url, { method: 'POST', headers: headers(undefined, JSON_BODY), body: list })
    expect(anonymous.status).toBe(400)

    const ended = await sessionID()
    const deleted = await fetch(fixture.url, { method: 'DELETE', headers: headers(ended) })
    expect(deleted.status).toBe(204)
    const afterEnd = await fetch(fixture.url, { method: 'POST', headers: headers(ended, JSON_BODY), body: list })
    expect(afterEnd.status).toBe(404)

    const session = await sessionID()
    const open = standalone(session)
    await fixture.listening(1)
    const again = await fetch(fixture.url, { headers: headers(session) })
    expect(again.status).toBe(409)
    open.close()

    expect((await initialize('http://evil.example')).status).toBe(403)

    const unknown = await fetch(fixture.url, {
      method: 'POST',
      headers: headers(session, { ...JSON_BODY, 'mcp-protocol-version': '1999-01-01' }),
      body: list,
    })
    expect(unknown.status).toBe(400)
  })

  it('ends the standalone stream when the session is deleted', async () => {
    const session = await sessionID()
    const stream = standalone(session)
    expect((await stream.nextEvent())?.id).toBe('n:1')

    const deleted = await fetch(fixture.url, { method: 'DELETE', headers: headers(session) })

    expect(deleted.status).toBe(204)
    expect(await stream.nextEvent()).toBeUndefined()
  })
})

describe('MCP 2026-07-28 with the SDK client', () => {
  const pinned: VersionNegotiation = { mode: { pin: MODERN_VERSION } }
  let fixture: MCPFixture
  beforeEach(async () => {
    fixture = await start('modern')
  })

  it('connects without a handshake and reports the modern era', async () => {
    const { client } = await connect(fixture, pinned)

    expect(client.getProtocolEra()).toBe('modern')
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name)).toEqual(['echo', 'count'])
    expect(textOf(await client.callTool({ name: 'echo', arguments: { text: 'hi' } }))).toBe('hi')
  })

  it("receives a tool's progress over the response stream, then its result", async () => {
    const { client } = await connect(fixture, pinned)
    const seen: number[] = []

    const result = await client.callTool(
      { name: 'count', arguments: { gated: true } },
      {
        onprogress: ({ progress: value }) => {
          seen.push(value)
          fixture.gate.open()
        },
      },
    )

    expect(seen).toEqual([1, 2, 3])
    expect(textOf(result)).toBe('3')
  })

  it('cancels a call by closing its stream', async () => {
    const { client } = await connect(fixture, pinned)
    const controller = new AbortController()

    const call = client.callTool(
      { name: 'count', arguments: { gated: true } },
      { signal: controller.signal, onprogress: () => controller.abort() },
    )

    await expect(call).rejects.toThrow()
    await fixture.cancelled
    expect(fixture.sent).toEqual([
      {
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: expect.anything(), progress: 1, total: 3 },
      },
    ])
  })

  it('falls back to the 2025 handshake against the legacy server', async () => {
    const legacy = await start('legacy')

    const { client } = await connect(legacy, { mode: 'auto' })

    expect(client.getProtocolEra()).toBe('legacy')
  })
})

describe('MCP 2026-07-28 by hand', () => {
  let fixture: MCPFixture
  beforeEach(async () => {
    fixture = await start('modern')
  })

  function request(id: number, method: string, params: Record<string, unknown> = {}, version = MODERN_VERSION) {
    return { jsonrpc: '2.0', id, method, params: { ...params, _meta: { [PROTOCOL_VERSION_KEY]: version } } }
  }

  function post(
    body: { method: string; params: Record<string, unknown> },
    extra: Record<string, string> = {},
  ): RequestInit {
    const version = (body.params._meta as Record<string, string>)[PROTOCOL_VERSION_KEY]!
    const name: Record<string, string> = body.method === 'tools/call' ? { 'mcp-name': String(body.params.name) } : {}
    return {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version,
        'mcp-method': body.method,
        ...name,
        ...extra,
      },
      body: JSON.stringify(body),
    }
  }

  function listen(id: number, toolsListChanged: boolean): EventStream {
    return openEventStream(
      fixture.url,
      post(request(id, 'subscriptions/listen', { notifications: { toolsListChanged } })),
    )
  }

  function acknowledgement(id: number, toolsListChanged: boolean): unknown {
    return {
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: { _meta: { [SUBSCRIPTION_ID_KEY]: id }, notifications: { toolsListChanged } },
    }
  }

  async function nextData(stream: EventStream): Promise<unknown> {
    const event = await stream.nextEvent()
    return event === undefined ? undefined : JSON.parse(event.data)
  }

  /** The data of every event left in `stream`, to its end. */
  async function restData(stream: EventStream): Promise<unknown[]> {
    const all: unknown[] = []
    for (let event = await stream.nextEvent(); event !== undefined; event = await stream.nextEvent()) {
      all.push(JSON.parse(event.data))
    }
    return all
  }

  it('acknowledges a subscription first, then sends the changes it asked for', async () => {
    const stream = listen(7, true)

    expect(await nextData(stream)).toEqual(acknowledgement(7, true))
    await fixture.listening(1)
    fixture.addTool('late')

    expect(await nextData(stream)).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
      params: { _meta: { [SUBSCRIPTION_ID_KEY]: 7 } },
    })
    stream.close()
  })

  it('sends no change a subscription did not ask for', async () => {
    const quiet = listen(1, false)
    const asked = listen(2, true)
    expect(await nextData(quiet)).toEqual(acknowledgement(1, false))
    expect(await nextData(asked)).toEqual(acknowledgement(2, true))

    await fixture.listening(2)
    fixture.addTool('late')

    expect(await nextData(asked)).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
      params: { _meta: { [SUBSCRIPTION_ID_KEY]: 2 } },
    })
    // The server shuts down: each stream ends with its closing result, and all it sent since is read to its end.
    await fixture.close()

    const closing = (id: number) => ({
      jsonrpc: '2.0',
      id,
      result: { resultType: 'complete', _meta: { [SUBSCRIPTION_ID_KEY]: id } },
    })
    expect(await restData(quiet)).toEqual([closing(1)])
    expect(await restData(asked)).toEqual([closing(2)])
  })

  it('keeps a silent listen stream alive with comments', async () => {
    const stream = listen(3, true)
    expect(await nextData(stream)).toEqual(acknowledgement(3, true))

    expect(await stream.next()).toEqual({ kind: 'comment', text: '' })
    stream.close()
  })

  it('tells proxies not to buffer', async () => {
    const stream = listen(4, true)
    const res = await stream.response

    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(res.headers.get('cache-control')).toBe('no-store, no-transform')
    stream.close()
  })

  it('refuses a header that contradicts the body', async () => {
    const res = await fetch(
      fixture.url,
      post(request(5, 'tools/call', { name: 'echo', arguments: { text: 'x' } }), { 'mcp-method': 'tools/list' }),
    )

    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32020)
  })

  it('accepts a tool name sent in the encoded header form', async () => {
    fixture.addTool('café')

    const res = await fetch(
      fixture.url,
      post(request(6, 'tools/call', { name: 'café', arguments: {} }), { 'mcp-name': '=?base64?Y2Fmw6k=?=' }),
    )

    expect(res.status).toBe(200)
  })

  it('refuses an unsupported version, naming the ones it speaks', async () => {
    const res = await fetch(fixture.url, post(request(8, 'tools/list', {}, '2099-01-01')))

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: number; data: { supported: string[] } } }
    expect(body.error.code).toBe(-32022)
    expect(body.error.data.supported).toEqual([MODERN_VERSION])
  })

  it('answers 405 with Allow for GET and DELETE', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(fixture.url, { method })
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toBe('POST')
    }
  })

  it('refuses a foreign Origin', async () => {
    const res = await fetch(fixture.url, post(request(9, 'tools/list'), { origin: 'http://evil.example' }))

    expect(res.status).toBe(403)
  })

  it('ignores a session id and a Last-Event-ID', async () => {
    const res = await fetch(
      fixture.url,
      post(request(10, 'tools/list'), { 'mcp-session-id': 'abc', 'last-event-id': 'x:1' }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('mcp-session-id')).toBeNull()
  })

  it('closes a listen stream with its result when the server shuts down', { timeout: 10_000 }, async () => {
    const stream = listen(11, true)
    expect(await nextData(stream)).toEqual(acknowledgement(11, true))
    await fixture.listening(1)

    await expect(fixture.close()).resolves.toBeUndefined()

    expect(await nextData(stream)).toEqual({
      jsonrpc: '2.0',
      id: 11,
      result: { resultType: 'complete', _meta: { [SUBSCRIPTION_ID_KEY]: 11 } },
    })
    expect(await stream.nextEvent()).toBeUndefined()
  })
})
