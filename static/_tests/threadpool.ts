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

/** Holds every libuv threadpool thread, so an asynchronous `node:fs` call waits until one is let go. */
export interface ThreadpoolHold {
  /** Lets one thread go to run what waits in the queue, then holds it again. */
  passOne(): void
  /** Lets every thread go and removes the FIFOs; calling it again does nothing. */
  release(): Promise<void>
}

/** Holds the threadpool until {@link ThreadpoolHold.release} is called. */
export async function holdThreadpool(): Promise<ThreadpoolHold> {
  // The pool is the process's: a test file that holds it must run in a process of its own (`pool: 'forks'`).
  const dir = await mkdtemp(join(tmpdir(), 'caffeine-threadpool-'))
  // As libuv sizes the pool.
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

/** `promise`, or a rejection naming `what` after 2 seconds. */
export function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Cannot wait for ${what}: it did not come within 2 seconds`)), 2_000)
  })

  return Promise.race([promise, expired]).finally(() => clearTimeout(timer))
}

/**
 * How many descriptors this process has open on `path`, read synchronously so it answers while the threadpool is held.
 */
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
