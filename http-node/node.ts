import type { EventEmitter } from 'node:events'
import type { ListenOptions } from 'node:net'

import type { ServerAdapter } from '@caffeinejs/http'
import { kHosting } from '@caffeinejs/http/platform'

import { destroyConnections, trackConnections, type NodeHTTPServer } from './connections.js'
import { createNodePlatform, serveNode, type NodeResponse } from './platform.js'
import { NodeServer, stopListening } from './server.js'
import { resolveNodeServerSettings, type NodeServerSettings } from './settings.js'

/** The Node adapter: what `.server(...)` takes under it, Node's server, and what `run(options)` listens with. */
export type NodeAdapter = ServerAdapter<NodeServerSettings, NodeHTTPServer, ListenOptions>

/**
 * Serves the application on node:http, node:https or node:http2, as `.server(...)` says, listening once `run()` is
 * called:
 *
 * ```ts
 * const app = createWebApplication({ config, adapter: node() }).server(() => ({ listen: { port: 3000 } })).mount(pets)
 * const { address } = await app.run()
 * ```
 *
 * `ctx.req.raw` is a `Request` whose URL follows the socket and the `Host` header, while `ctx.req.host` and
 * `ctx.req.protocol` follow `trustProxy`. Narrow `ctx.platform` on `name === 'node'` to reach Node's request and
 * response. A request `app.request()` sends runs on the fetch platform instead, with no Node request or response.
 */
export function node(): NodeAdapter {
  return {
    [kHosting]: settings => {
      const { engine, listen, createServer, sendTimeout } = resolveNodeServerSettings(settings)

      return {
        settings: engine,
        serve: async (server, context, customize) => {
          const platform = createNodePlatform(context.logger, sendTimeout)
          const http = createServer((_req, res) => serveNode(server, platform, res))
          // Tracked first: a callback may make the server listen, and every connection it then accepts must be one a
          // close can end.
          const open = trackConnections(http)

          try {
            await customize(http)
          } catch (err) {
            destroyConnections(open)
            await stopListening(http)
            throw err
          }

          // Marked and handed on as a request: its 100 goes out when its body is first read, and native `request`
          // observers still see it. A listener the server callback or `app.instance` added owns these requests
          // instead, as on a bare Node server. One arriving while the callback runs gets Node's own 100.
          if (http.listenerCount('checkContinue') === 0) {
            const emitter = http as EventEmitter
            const emit = emitter.emit.bind(emitter)
            // Kept so Node hands these requests over rather than send its own 100: who answers is decided in `emit`.
            const listener = (): void => undefined
            emitter.on('checkContinue', listener)
            // Decided before any listener runs: Node removes a one-shot listener before calling it.
            emitter.emit = (event: string | symbol, ...args: unknown[]): boolean => {
              if (event !== 'checkContinue') {
                return emit(event, ...args)
              }
              const listeners = emitter.rawListeners(event)
              if (listeners.length !== 1 || listeners[0] !== listener) {
                return emit(event, ...args)
              }
              const [req, res] = args as [unknown, NodeResponse]
              platform.continuing.add(res)
              return emit('request', req, res)
            }
          }

          return new NodeServer(http, server, listen, open, context.logger)
        },
      }
    },
  }
}
