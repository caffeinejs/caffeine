import type { Server } from 'node:http'
import type { Http2SecureServer, Http2Server } from 'node:http2'
import type { Server as HTTPSServer } from 'node:https'
import type { Server as NetServer, Socket } from 'node:net'
import { Server as TLSServer } from 'node:tls'

import type { ServerAddress } from '@caffeinejs/http'
import { addressOf } from '@caffeinejs/http/platform'

/** Every server the Node adapter builds: what `app.instance` is under `node()`. */
export type NodeHTTPServer = Server | HTTPSServer | Http2Server | Http2SecureServer

/** Keeps every TCP connection `server` has open, for {@link destroyConnections}. */
export function trackConnections(server: NetServer): Set<Socket> {
  // Node can destroy neither an HTTP/2 server's connections nor one whose TLS handshake never finished.
  const open = new Set<Socket>()
  server.on('connection', (socket: Socket) => {
    open.add(socket)
    socket.once('close', () => open.delete(socket))
  })
  return open
}

/** Cuts every connection in `open`, whatever it is doing. */
export function destroyConnections(open: ReadonlySet<Socket>): void {
  for (const socket of open) {
    socket.destroy()
  }
}

/** Where `server` is listening, or `undefined` while it is not. */
export function serverAddress(server: NetServer): ServerAddress | undefined {
  // `null` when nothing is listening; a string when bound to a Unix socket or a named pipe.
  const bound = server.address()

  // Both HTTPS and HTTP/2 over TLS servers are TLS servers.
  return bound == null ? undefined : addressOf(server instanceof TLSServer ? 'https' : 'http', bound)
}
