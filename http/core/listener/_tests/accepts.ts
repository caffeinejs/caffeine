import { connect } from 'node:net'

/** Whether a TCP connection to the host and port of `origin` is accepted; rejects on any error but a refusal. */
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
