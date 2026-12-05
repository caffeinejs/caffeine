import { execFileSync } from 'node:child_process'
import { closeSync, constants, openSync, readdirSync, readlinkSync } from 'node:fs'
import { type FileHandle, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'

interface Held {
  readonly fifo: string
  readonly reader: Promise<FileHandle>
  released: boolean
}

/**
 * Every libuv threadpool thread held in an `open` of a FIFO no writer has opened, so an asynchronous `node:fs` call
 * waits in the queue behind them. Synchronous calls run on the main thread and still go through.
 *
 * The pool is the process's: a test file holding it runs in a process of its own (`pool: 'forks'`), or another file's
 * held opens could take the thread it passes.
 */
export interface ThreadpoolHold {
  /**
   * Lets one thread go, which runs what waits in the queue, then holds it again behind those: a call queued from now
   * on waits.
   */
  passOne(): void
  /** Lets every thread go and removes the FIFOs. Calling it again does nothing. */
  release(): Promise<void>
}

/** Holds the threadpool, sized by `UV_THREADPOOL_SIZE` as libuv reads it: 4 when unset, otherwise 1 to 1024. */
export async function holdThreadpool(): Promise<ThreadpoolHold> {
  const dir = await mkdtemp(join(tmpdir(), 'caffeine-threadpool-'))
  const set = process.env.UV_THREADPOOL_SIZE
  const size = set === undefined ? 4 : Math.min(Math.max(Number.parseInt(set, 10) || 0, 1), 1024)
  const held: Held[] = []
  let next = 0
  let released: Promise<void> | undefined

  const hold = (): void => {
    const fifo = join(dir, String(next++))
    execFileSync('mkfifo', [fifo])
    held.push({ fifo, reader: open(fifo, 'r'), released: false })
  }

  // Lets one held open complete, when its thread is in it: a writer's open meets the reader waiting there. Non-blocking,
  // so a reader still queued fails the open with ENXIO rather than block the main thread.
  const letGo = (one: Held): boolean => {
    try {
      closeSync(openSync(one.fifo, constants.O_WRONLY | constants.O_NONBLOCK))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENXIO') {
        return false
      }

      throw err
    }

    one.released = true
    return true
  }

  for (let i = 0; i < size; i++) {
    hold()
  }

  return {
    passOne() {
      if (!held.some(one => !one.released && letGo(one))) {
        throw new Error('Cannot pass a thread: no held open has started')
      }

      hold()
    },
    release() {
      released ??= (async () => {
        // A reader still queued starts once one before it is let go.
        while (held.some(one => !one.released)) {
          held.filter(one => !one.released).forEach(letGo)
          await setImmediate()
        }

        await Promise.all(held.map(async one => (await one.reader).close()))
        await rm(dir, { recursive: true, force: true })
      })()

      return released
    },
  }
}

/**
 * `promise`, or a rejection naming `what` after 2 seconds: a test that waits while it holds the threadpool reaches its
 * `finally` and lets the pool go even when the server never answers.
 */
export function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Cannot wait for ${what}: it did not come within 2 seconds`)), 2_000)
  })

  return Promise.race([promise, expired]).finally(() => clearTimeout(timer))
}

/** How many descriptors this process has open on `path`. Synchronous, so it answers while the threadpool is held. */
export function descriptorsOn(path: string): number {
  return readdirSync('/proc/self/fd')
    .map(fd => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`)
      } catch {
        return ''
      }
    })
    .filter(target => target === path).length
}
