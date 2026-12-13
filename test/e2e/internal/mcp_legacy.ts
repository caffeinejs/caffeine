import { randomUUID } from 'node:crypto'

import { type IContext, Router, SSE, type SSEEvent } from '@caffeinejs/http'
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
  LEGACY_VERSION,
  type MCPFixture,
  refuseForeignOrigin,
  rpcError,
  type RPCMessage,
  toolList,
} from './mcp_fixture.js'

/** The messages of one call's stream, kept so a client can resume it, and where new ones are published. */
interface StreamLog {
  readonly id: string
  readonly messages: unknown[]
  readonly live: Hub
}

interface Session {
  readonly id: string
  readonly notifications: Hub
  standalone: boolean
  seq: number
  readonly streams: Map<string, StreamLog>
  /** Aborted when the session ends: the calls' work stops. */
  readonly work: AbortController
}

type FollowMode = 'prime' | 'disconnect' | 'resume'

/** The id of message `n` (1-based) of `log`; 0 is the priming event. */
function eventID(log: StreamLog, n: number): string {
  return `${log.id}:${n}`
}

/** The index an event of `log` carries after the `:` of its id. */
function indexOf(event: SSEEvent): number {
  const id = event.id ?? ''
  return Number(id.slice(id.indexOf(':') + 1))
}

/**
 * The events of `log` after message `after`: the kept ones first, then the live ones not sent yet. It subscribes
 * before reading what is kept, so nothing published meanwhile is lost, and ends when `log.live` ends. In `disconnect`
 * mode it returns after the first message, once it told the client to come back soon.
 */
async function* follow(
  log: StreamLog,
  after: number,
  signal: AbortSignal,
  mode: FollowMode,
  onCut: () => void = () => undefined,
): AsyncGenerator<SSEEvent, void, undefined> {
  let last = after
  try {
    yield* replay(
      log,
      signal,
      mode,
      () => last,
      index => (last = index),
    )
  } finally {
    // The call's own response let go before its result was sent: the work goes on, for a client to resume.
    if (mode !== 'resume' && last < 4) {
      onCut()
    }
  }
}

async function* replay(
  log: StreamLog,
  signal: AbortSignal,
  mode: FollowMode,
  sent: () => number,
  mark: (index: number) => void,
): AsyncGenerator<SSEEvent, void, undefined> {
  const live = log.live.subscribe(signal)
  if (mode !== 'resume') {
    yield { id: eventID(log, 0), data: '' }
  }
  if (mode === 'disconnect') {
    yield { retry: 10 * Millisecond }
  }

  while (sent() < log.messages.length) {
    const index = sent() + 1
    mark(index)
    yield { id: eventID(log, index), data: log.messages[index - 1] }
    if (mode === 'disconnect') {
      return
    }
  }

  for await (const event of live) {
    const index = indexOf(event)
    if (index > sent()) {
      mark(index)
      yield event
      if (mode === 'disconnect') {
        return
      }
    }
  }
}

/** Starts an MCP server of revision 2025-11-25: sessions, a standalone GET stream and resumable call streams. */
export async function startLegacyMCP(): Promise<MCPFixture> {
  const sessions = new Map<string, Session>()
  const tools = [...INITIAL_TOOLS]
  const gate = new Gate()
  const listening = new Counter()
  const cancelled = Promise.withResolvers<void>()
  const finished = new Finished()
  let sent: unknown[] = []
  let origin = ''

  // The session a request names, or the answer that refuses it.
  const sessionOf = (ctx: IContext): Session | Response => {
    const id = ctx.req.header('mcp-session-id')
    if (id === undefined) {
      return new Response(null, { status: 400 })
    }
    const session = sessions.get(id)
    if (session === undefined) {
      return new Response(null, { status: 404 })
    }
    if (ctx.req.header('mcp-protocol-version') !== LEGACY_VERSION) {
      return new Response(null, { status: 400 })
    }
    return session
  }

  const endSession = (session: Session): void => {
    sessions.delete(session.id)
    session.work.abort()
    session.notifications.close()
    for (const log of session.streams.values()) {
      log.live.close()
    }
  }

  // The call runs detached from the response that carries it: it goes on when that response ends.
  const startCount = (session: Session, message: RPCMessage): StreamLog => {
    const log: StreamLog = { id: `s${session.streams.size + 1}`, messages: [], live: new Hub() }
    session.streams.set(log.id, log)
    sent = log.messages
    const done = finished.start()
    void (async () => {
      try {
        for await (const result of countMessages(message, gate, session.work.signal)) {
          log.messages.push(result)
          log.live.publish({ id: eventID(log, log.messages.length), data: result })
        }
        if (log.messages.length === 4) {
          done()
        }
      } finally {
        log.live.close()
      }
    })()
    return log
  }

  const post = (ctx: IContext): unknown => {
    const message = ctx.req.body() as RPCMessage
    if (message.method === 'server/discover') {
      return json(400, rpcError(message, -32601, 'Method not found'))
    }

    if (message.method === 'initialize') {
      const id = randomUUID()
      sessions.set(id, {
        id,
        notifications: new Hub(),
        standalone: false,
        seq: 0,
        streams: new Map(),
        work: new AbortController(),
      })
      return json(
        200,
        {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: LEGACY_VERSION,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'caffeine-mcp-legacy', version: '1.0.0' },
          },
        },
        { 'mcp-session-id': id },
      )
    }

    const session = sessionOf(ctx)
    if (session instanceof Response) {
      return session
    }

    if (message.id === undefined) {
      return new Response(null, { status: 202 })
    }

    if (message.method === 'tools/list') {
      return json(200, { jsonrpc: '2.0', id: message.id, result: { tools: toolList(tools) } })
    }

    if (message.method === 'tools/call' && message.params?.name === 'echo') {
      return json(200, { jsonrpc: '2.0', id: message.id, result: echoResult(message) })
    }

    if (message.method === 'tools/call' && message.params?.name === 'count') {
      const log = startCount(session, message)
      const mode = message.params.arguments?.disconnect === true ? 'disconnect' : 'prime'
      return SSE(signal => follow(log, 0, signal, mode, () => cancelled.resolve()))
    }

    return json(200, rpcError(message, -32601, 'Method not found'))
  }

  const get = (ctx: IContext): unknown => {
    const session = sessionOf(ctx)
    if (session instanceof Response) {
      return session
    }

    const resume = ctx.req.header('last-event-id')
    if (resume !== undefined && !resume.startsWith('n:')) {
      const at = resume.lastIndexOf(':')
      const log = session.streams.get(resume.slice(0, at))
      const after = Number(resume.slice(at + 1))
      if (log === undefined || at === -1 || !Number.isSafeInteger(after) || after < 0) {
        return new Response(null, { status: 400 })
      }
      return SSE(signal => follow(log, after, signal, 'resume'))
    }

    if (session.standalone) {
      return new Response(null, { status: 409 })
    }

    // Its events are not kept, so they are never replayed.
    return SSE(async function* (signal) {
      session.standalone = true
      try {
        const frames = session.notifications.subscribe(signal)
        listening.add()
        yield { id: `n:${++session.seq}`, data: '' }
        yield* frames
      } finally {
        session.standalone = false
      }
    })
  }

  const remove = (ctx: IContext): unknown => {
    const session = sessionOf(ctx)
    if (session instanceof Response) {
      return session
    }
    endSession(session)
    return new Response(null, { status: 204 })
  }

  const running = await startApp(app => {
    refuseForeignOrigin(app, () => origin)
    app.shutdown(s => s.shutdownTimeout(1 * Second))
    app.mount(new Router().post('/mcp', post).get('/mcp', get).delete('/mcp', remove))
  })
  origin = running.origin

  return {
    url: `${running.origin}/mcp`,
    origin: running.origin,
    addTool: name => {
      tools.push(name)
      for (const session of sessions.values()) {
        session.notifications.publish({
          id: `n:${++session.seq}`,
          data: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
        })
      }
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
    get sessions() {
      return sessions.size
    },
    close: async () => {
      await running.close()
      for (const session of [...sessions.values()]) {
        endSession(session)
      }
    },
  }
}
