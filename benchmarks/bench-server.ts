import type { ChildProcess } from 'node:child_process'
import { connect, createServer } from 'node:net'

/**
 * Whether something accepts connections on `port` at `host`.
 */
export function isListening(port: number, host: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(port, host)

    socket.once('connect', () => {
      socket.end()
      resolve(true)
    })

    socket.once('error', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

/**
 * Rejects when `port` is already taken: a benchmark would otherwise measure whatever holds it,
 * such as a server an earlier run left behind.
 *
 * A process bound to loopback alone does not stop another from binding every interface, yet it
 * answers the clients, so loopback is probed as well.
 */
export async function assertPortFree(port: number): Promise<void> {
  const inUse = (): Error =>
    new Error(`Cannot start the benchmark: port ${port} is in use. Stop the process holding it and run again`)

  for (const host of ['127.0.0.1', '::1']) {
    if (await isListening(port, host)) {
      throw inUse()
    }
  }

  await new Promise<void>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', (err: NodeJS.ErrnoException) => {
      reject(err.code === 'EADDRINUSE' ? inUse() : err)
    })
    probe.listen(port, '0.0.0.0', () => probe.close(() => resolve()))
  })
}

/**
 * Stops a benchmark server: `SIGTERM`, then `SIGKILL` if it is still running 2 seconds later.
 * Resolves once it has exited, so its port is free again, and at once for a child that never
 * started: Bun emits no `exit` for one.
 */
export function stopServer(child: ChildProcess): Promise<void> {
  return new Promise(resolve => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const forceKill = setTimeout(() => child.kill('SIGKILL'), 2000)
    const done = (): void => {
      clearTimeout(forceKill)
      resolve()
    }
    child.once('exit', done)
    child.once('close', done)
    child.kill('SIGTERM')
  })
}
