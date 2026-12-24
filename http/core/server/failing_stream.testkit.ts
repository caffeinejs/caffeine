import { Readable } from 'node:stream'

/** A Node stream that fails with `failure` as it is destroyed, as a file that is not there does. */
export function failing(failure: Error): Readable {
  return new Readable({ read: () => undefined, destroy: (_err, done) => done(failure) })
}

/** Waits until the failure of `source` is out: `closed` is set before `error` is emitted, on the next tick. */
export async function lost(source: Readable): Promise<void> {
  while (!source.closed) {
    await new Promise(resolve => setImmediate(resolve))
  }
  await new Promise(resolve => setImmediate(resolve))
}

/** What reached `uncaughtException` while `run` did: without a listener, each of them ends the process. */
export async function uncaughtDuring(run: () => Promise<void>): Promise<unknown[]> {
  const heard: unknown[] = []
  const hear = (err: unknown): void => void heard.push(err)
  process.on('uncaughtException', hear)
  try {
    await run()
  } finally {
    process.off('uncaughtException', hear)
  }
  return heard
}
