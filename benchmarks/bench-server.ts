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

/** Rejects when `port` is already taken. */
export async function assertPortFree(port: number): Promise<void> {
  const inUse = (): Error =>
    new Error(`Cannot start the benchmark: port ${port} is in use. Stop the process holding it and run again`)

  // A process bound to loopback alone does not stop another from binding every interface, yet it answers the clients.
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

/** Stops a benchmark server, by force after 2 seconds, and resolves once it has exited. */
export function stopServer(child: ChildProcess): Promise<void> {
  return new Promise(resolve => {
    // Bun emits no `exit` for a child that never started.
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
