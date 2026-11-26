import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { assertPortFree, isListening, stopServer } from '../bench-server.js'

const serverPath = fileURLToPath(new URL('./server.ts', import.meta.url))

function waitForPort(child: ChildProcess, port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  return new Promise((resolve, reject) => {
    let failed = false

    // Stays attached once the server is up: a child process with no `error` listener throws when one is emitted.
    child.once('error', err => {
      failed = true
      reject(new Error(`Cannot start the benchmark server: ${err.message}`))
    })

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      failed = true
      const cause = signal === null ? `code ${code}` : `signal ${signal}`
      reject(new Error(`Cannot start the benchmark server: it exited (${cause}) before listening on port ${port}`))
    }
    child.once('exit', onExit)

    const attempt = async (): Promise<void> => {
      if (failed) {
        return
      }

      if (await isListening(port, 'localhost')) {
        child.off('exit', onExit)
        resolve()
        return
      }

      if (Date.now() > deadline) {
        reject(new Error(`Cannot start the benchmark server: nothing listened on port ${port} within ${timeoutMs}ms`))
        return
      }

      setTimeout(attempt, 100)
    }

    void attempt()
  })
}

/**
 * Spawns `server.ts` as a child process and waits for it to accept connections. Returns a `stop()`
 * function that resolves once the child has exited — await it once the benchmark run finishes.
 *
 * Fails when `port` is already taken. The child exits on its own once this process ends, however
 * it ends: it holds a pipe to this process as its stdin, and the pipe closes with it.
 */
export async function spawnServer(port: number): Promise<() => Promise<void>> {
  await assertPortFree(port)

  const child = spawn('node', ['--import=tsx', serverPath], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['pipe', 'ignore', 'inherit'],
  })

  try {
    await waitForPort(child, port)
  } catch (error) {
    await stopServer(child)
    throw error
  }

  return () => stopServer(child)
}
