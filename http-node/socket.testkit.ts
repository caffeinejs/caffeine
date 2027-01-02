import type { Socket } from 'node:net'
import type { TLSSocket } from 'node:tls'

/** Reads what arrives on `socket` until `done` says it is all there, or the connection has closed. */
export function reading(socket: Socket | TLSSocket, done: (received: string) => boolean): Promise<string> {
  socket.setEncoding('utf8')
  return new Promise(resolve => {
    let received = ''
    socket.on('data', (chunk: string) => {
      received += chunk
      if (done(received)) {
        resolve(received)
      }
    })
    socket.on('close', () => resolve(received))
  })
}
