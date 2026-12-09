import { connect } from 'node:net'

/**
 * Whether something listens at `origin`: `true` when a TCP connection to its host and port is accepted, `false`
 * when it is refused. Rejects on any other error.
 */
export function accepts(origin: string): Promise<boolean> {
  const { hostname, port } = new URL(origin)

  return new Promise((resolve, reject) => {
    let outcome: boolean | Error = false
    const socket = connect(Number(port), hostname)
    socket.once('connect', () => {
      outcome = true
      socket.destroy()
    })
    socket.once('error', (err: NodeJS.ErrnoException) => {
      outcome = err.code === 'ECONNREFUSED' ? false : err
    })
    socket.once('close', () => (outcome instanceof Error ? reject(outcome) : resolve(outcome)))
  })
}
