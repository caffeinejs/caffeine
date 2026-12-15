import type { Logger } from '@caffeinejs/application/logger'
import type { Duration } from '@caffeinejs/std/duration'
import type { QueueEvents, Worker } from 'bullmq'

import { type ClassTarget, withInstance } from './instance.js'

export interface Subscription {
  /** Resolves once no method is running. */
  settled(): Promise<void>
}

interface EventMethods {
  readonly target: ClassTarget
  readonly events: ReadonlyMap<string | symbol, string>
}

interface Emitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown
}

/**
 * Calls each method when its event fires, and logs what it throws: nothing awaits an event listener, so a rejection
 * would end the process. Also logs the emitter's own `error` events.
 */
export function subscribe(emitter: Worker | QueueEvents, plans: readonly EventMethods[], log: Logger): Subscription {
  // The two emitters type their events apart; the plan has already matched each event to its emitter.
  const source = emitter as unknown as Emitter
  const running = new Set<Promise<void>>()

  for (const { target, events } of plans) {
    for (const [method, event] of events) {
      source.on(event, (...args) => {
        const call = withInstance(target, log, async instance => void (await instance[method]!(...args)))
          .catch((err: unknown) => log.error({ err, event, method: String(method) }, 'Cannot handle a BullMQ event'))
          .finally(() => running.delete(call))
        running.add(call)
      })
    }
  }

  source.on('error', err => log.error({ err }, 'BullMQ reported an error'))

  return {
    settled: async () => {
      // A method may make the emitter fire again while the others finish.
      while (running.size > 0) {
        await Promise.all(running)
      }
    },
  }
}

/** Waits for `work`, which never rejects, up to `budget`. Resolves to whether it ended in time. */
export async function settledWithin(work: Promise<unknown>, budget: Duration): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), budget)
  })

  try {
    return await Promise.race([work.then(() => true), expired])
  } finally {
    clearTimeout(timer)
  }
}
