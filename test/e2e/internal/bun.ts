import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/** Spawns `bun` on `fixture` with `args`, and resolves once the fixture prints a JSON line naming its `origin`. */
export async function startBun(
  fixture: URL,
  args: readonly string[],
): Promise<{ origin: string; close(): Promise<void> }> {
  const child = spawn('bun', [fileURLToPath(fixture), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => (stderr += String(chunk)))

  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGKILL')
      await exited
    }
  }

  const origin = await new Promise<string>((resolve, reject) => {
    let buffered = ''
    child.stdout.on('data', chunk => {
      buffered += String(chunk)
      let end: number
      while ((end = buffered.indexOf('\n')) !== -1) {
        const text = buffered.slice(0, end)
        buffered = buffered.slice(end + 1)
        // Only the fixture's line names an origin: a log line, JSON or not, is passed over.
        let origin: unknown
        try {
          origin = (JSON.parse(text) as { origin?: unknown } | null)?.origin
        } catch {
          continue
        }
        if (typeof origin === 'string') {
          resolve(origin)
        }
      }
    })
    child.once('exit', code => reject(new Error(`bun exited with ${code} first: ${stderr}`)))
    child.once('error', err => reject(err))
  }).catch(async (err: unknown) => {
    await close()
    throw err
  })

  return { origin, close }
}
