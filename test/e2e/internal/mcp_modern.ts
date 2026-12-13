import { type IContext, Router, SSE } from '@caffeinejs/http'
import { Millisecond, Second } from '@caffeinejs/std/duration'

import { startApp } from './app.js'
import { Gate } from './gate.js'
import { Hub } from './hub.js'
import {
  countMessages,
  Counter,
  echoResult,
  Finished,
  INITIAL_TOOLS,
  json,
  type MCPFixture,
  MODERN_VERSION,
  PROTOCOL_VERSION_KEY,
  refuseForeignOrigin,
  rpcError,
  type RPCMessage,
  SERVER_INFO_KEY,
  SUBSCRIPTION_ID_KEY,
  toolList,
} from './mcp_fixture.js'

const BASE64_NAME = /^=\?base64\?(.*)\?=$/

/** `Mcp-Name` as the client meant it: a value of the form `=?base64?…?=` is the base64 of its UTF-8 bytes. */
function decodeName(header: string | undefined): string | undefined {
  const encoded = header === undefined ? undefined : BASE64_NAME.exec(header)
  return encoded ? Buffer.from(encoded[1] ?? '', 'base64').toString('utf8') : header
}

/** The answer that refuses a request whose headers do not match its body, or whose version is not served; else none. */
function refusal(ctx: IContext, message: RPCMessage): Response | undefined {
  const version = ctx.req.header('mcp-protocol-version')
  const method = ctx.req.header('mcp-method')
  if (
    version === undefined ||
    method === undefined ||
    version !== message.params?._meta?.[PROTOCOL_VERSION_KEY] ||
    method !== message.method ||
    (message.method === 'tools/call' && decodeName(ctx.req.header('mcp-name')) !== message.params?.name)
  ) {
    return json(400, rpcError(message, -32020, 'Header mismatch'))
  }

  if (version !== MODERN_VERSION) {
    return json(
      400,
      rpcError(message, -32022, 'Unsupported protocol version', { supported: [MODERN_VERSION], requested: version }),
    )
  }

  return undefined
}

/** Starts an MCP server of revision 2026-07-28: no session, every request on its own, `subscriptions/listen` streams. */
export async function startModernMCP(): Promise<MCPFixture> {
  const tools = [...INITIAL_TOOLS]
  const gate = new Gate()
  const listening = new Counter()
  const changes = new Hub()
  const cancelled = Promise.withResolvers<void>()
  const finished = new Finished()
  let sent: unknown[] = []
  let origin = ''

  const complete = (message: RPCMessage, result: Readonly<Record<string, unknown>>): Response =>
    json(200, { jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', ...result } })

  const count = (message: RPCMessage): unknown => {
    const messages: unknown[] = []
    sent = messages
    const done = finished.start()
    // The work runs in the stream: it stops when the stream is released.
    return SSE(async function* (signal) {
      let wrote = false
      try {
        for await (const result of countMessages(message, gate, signal, { resultType: 'complete' })) {
          messages.push(result)
          wrote = messages.length === 4
          yield { data: result }
          if (wrote) {
            done()
          }
        }
      } finally {
        if (!wrote) {
          cancelled.resolve()
        }
      }
    })
  }

  const listen = (message: RPCMessage): unknown => {
    const id = message.id
    const toolsListChanged = message.params?.notifications?.toolsListChanged === true
    return SSE(
      async function* (signal) {
        const frames = changes.subscribe(signal)
        listening.add()
        yield {
          data: {
            jsonrpc: '2.0',
            method: 'notifications/subscriptions/acknowledged',
            params: { _meta: { [SUBSCRIPTION_ID_KEY]: id }, notifications: { toolsListChanged } },
          },
        }
        for await (const _ of frames) {
          if (toolsListChanged) {
            yield {
              data: {
                jsonrpc: '2.0',
                method: 'notifications/tools/list_changed',
                params: { _meta: { [SUBSCRIPTION_ID_KEY]: id } },
              },
            }
          }
        }
        // `changes` ended for this stream, which its signal's abort causes: the subscription closes gracefully.
        yield { data: { jsonrpc: '2.0', id, result: { resultType: 'complete', _meta: { [SUBSCRIPTION_ID_KEY]: id } } } }
      },
      { keepAlive: 50 * Millisecond },
    )
  }

  const post = (ctx: IContext): unknown => {
    const message = ctx.req.body() as RPCMessage
    const refused = refusal(ctx, message)
    if (refused !== undefined) {
      return refused
    }

    if (message.id === undefined) {
      return new Response(null, { status: 202 })
    }

    switch (message.method) {
      case 'server/discover':
        return complete(message, {
          supportedVersions: [MODERN_VERSION],
          capabilities: { tools: { listChanged: true } },
          _meta: { [SERVER_INFO_KEY]: { name: 'caffeine-mcp-modern', version: '1.0.0' } },
        })
      case 'tools/list':
        // A cacheable result of this revision carries its freshness: 0 is "immediately stale".
        return complete(message, { tools: toolList(tools), ttlMs: 0, cacheScope: 'private' })
      case 'tools/call':
        if (message.params?.name === 'count') {
          return count(message)
        }
        if (tools.includes(message.params?.name ?? '')) {
          return complete(message, echoResult(message))
        }
        break
      case 'subscriptions/listen':
        return listen(message)
    }

    return json(404, rpcError(message, -32601, 'Method not found'))
  }

  const notAllowed = (): Response => new Response(null, { status: 405, headers: { allow: 'POST' } })

  const running = await startApp(app => {
    refuseForeignOrigin(app, () => origin)
    app.shutdown(s => s.shutdownTimeout(1 * Second))
    app.mount(new Router().post('/mcp', post).get('/mcp', notAllowed).delete('/mcp', notAllowed))
  })
  origin = running.origin

  return {
    url: `${running.origin}/mcp`,
    origin: running.origin,
    addTool: name => {
      tools.push(name)
      changes.publish({ data: 'tick' })
    },
    gate,
    listening: count => listening.reached(count),
    cancelled: cancelled.promise,
    get sent() {
      return sent
    },
    get finished() {
      return finished.promise
    },
    sessions: 0,
    close: () => running.close(),
  }
}
