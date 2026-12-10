import { ErrHTTPForbidden } from '@caffeinejs/http'

import type { E2EApplication } from './app.js'
import type { Gate } from './gate.js'

/** An MCP server on a real socket, built on Caffeine routes, for one revision of the Streamable HTTP transport. */
export interface MCPFixture {
  /** `http://localhost:<port>/mcp` */
  readonly url: string
  readonly origin: string
  /** Adds a tool and tells every notification stream that the list changed. */
  addTool(name: string): void
  /** A `count` call whose arguments hold `gated: true` waits on it before its second and third progress message. */
  readonly gate: Gate
  /** Resolves when `count` notification streams are subscribed, in all. */
  listening(count: number): Promise<void>
  /** Resolves when a `count` call's stream was released before its result was sent. */
  readonly cancelled: Promise<void>
  /** Every JSON-RPC message written for the last `count` call, in order. */
  readonly sent: readonly unknown[]
  /** Resolves when the last `count` call wrote its result. */
  readonly finished: Promise<void>
  /** Open sessions: always 0 on the modern fixture. */
  readonly sessions: number
  close(): Promise<void>
}

/** A JSON-RPC message as a client posts it: a request, or a notification when it has no `id`. */
export interface RPCMessage {
  readonly jsonrpc: '2.0'
  readonly id?: string | number
  readonly method: string
  readonly params?: {
    readonly name?: string
    readonly arguments?: Readonly<Record<string, unknown>>
    readonly _meta?: Readonly<Record<string, unknown>>
    readonly notifications?: { readonly toolsListChanged?: boolean }
  }
}

export const LEGACY_VERSION = '2025-11-25'
export const MODERN_VERSION = '2026-07-28'
export const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
export const SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId'
export const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo'

/** The tools a fixture starts with. */
export const INITIAL_TOOLS: readonly string[] = ['echo', 'count']

export function toolList(names: readonly string[]): unknown[] {
  return names.map(name => ({ name, description: `The ${name} tool`, inputSchema: { type: 'object' } }))
}

export function echoResult(message: RPCMessage): { content: unknown[]; isError: false } {
  return { content: [{ type: 'text', text: message.params?.arguments?.text }], isError: false }
}

export const COUNT_RESULT = { content: [{ type: 'text', text: '3' }], isError: false } as const

/** A JSON body under `status`, with `headers` beside its type. */
export function json(status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/** A JSON-RPC error answering `message`. */
export function rpcError(message: RPCMessage, code: number, text: string, data?: unknown): unknown {
  return {
    jsonrpc: '2.0',
    id: message.id ?? null,
    error: { code, message: text, ...(data === undefined ? {} : { data }) },
  }
}

/** Refuses a request whose `Origin` is present and is not the fixture's own, as both revisions require. */
export function refuseForeignOrigin(app: E2EApplication, origin: () => string): void {
  app.onRequest(ctx => {
    const sent = ctx.req.header('origin')
    if (sent !== undefined && sent !== origin()) {
      throw new ErrHTTPForbidden()
    }
  })
}

/**
 * The messages of a `count` call: three progress notifications, then its result with `result` merged in. A gated call
 * waits on `gate` before the second and the third; once `signal` aborts, nothing more is produced.
 */
export async function* countMessages(
  message: RPCMessage,
  gate: Gate,
  signal: AbortSignal,
  result: Readonly<Record<string, unknown>> = {},
): AsyncGenerator<unknown, void, undefined> {
  const gated = message.params?.arguments?.gated === true
  const progressToken = message.params?._meta?.progressToken
  for (let progress = 1; progress <= 3; progress++) {
    if (gated && progress > 1) {
      await gate.wait(signal)
    }
    if (signal.aborted) {
      return
    }
    yield { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress, total: 3 } }
  }

  if (signal.aborted) {
    return
  }
  yield { jsonrpc: '2.0', id: message.id, result: { ...COUNT_RESULT, ...result } }
}

/**
 * When the last call wrote its result. Read before any call, it waits for the first; read after a call started, it is
 * that call's own.
 */
export class Finished {
  #current = Promise.withResolvers<void>()
  #started = false

  /** A call starts: what it calls once it wrote its result. */
  start(): () => void {
    if (this.#started) {
      this.#current = Promise.withResolvers<void>()
    }
    this.#started = true
    const { resolve } = this.#current
    return () => resolve()
  }

  get promise(): Promise<void> {
    return this.#current.promise
  }
}

/** A count that resolves each wait once it reached the count the wait names. */
export class Counter {
  #count = 0
  readonly #waits: { readonly count: number; readonly resolve: () => void }[] = []

  add(): void {
    this.#count++
    for (const wait of this.#waits.filter(entry => entry.count <= this.#count)) {
      this.#waits.splice(this.#waits.indexOf(wait), 1)
      wait.resolve()
    }
  }

  reached(count: number): Promise<void> {
    if (this.#count >= count) {
      return Promise.resolve()
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#waits.push({ count, resolve })
    return promise
  }
}
