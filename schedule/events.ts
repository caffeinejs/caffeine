import { channel } from 'node:diagnostics_channel'
import { captureRejectionSymbol, EventEmitter } from 'node:events'

import type { Logger } from '@caffeinejs/application/logger'
import type { Duration } from '@caffeinejs/std/duration'

/** The `node:diagnostics_channel` name of each event. A channel carries the events of every application in the process. */
export const SCHEDULE_CHANNELS = { run: 'caffeinejs:schedule:run' } as const

/** `skipped` is a run whose lock was not granted. `failed` is one that threw, or whose lock could not be taken. */
export type JobRunOutcome = 'executed' | 'skipped' | 'failed'

export interface JobRunEvent {
  readonly name: string
  readonly outcome: JobRunOutcome
  /** How long the job took. Absent when it did not start. */
  readonly duration?: Duration
  /** What the run failed with. */
  readonly error?: unknown
}

export interface ScheduleEventMap {
  run: [JobRunEvent]
}

/** What the jobs of one application did. A listener that throws never fails a run. */
export class ScheduleEvents extends EventEmitter<ScheduleEventMap> {
  readonly #log: Logger
  readonly #reported = new Set<string>()

  constructor(log: Logger) {
    super({ captureRejections: true })
    this.#log = log
  }

  override emit(event: string | symbol, ...args: unknown[]): boolean {
    try {
      return (super.emit as (event: string | symbol, ...args: unknown[]) => boolean)(event, ...args)
    } catch (error) {
      this.#report(event, error)
      return true
    }
  }

  override [captureRejectionSymbol](error: Error, event: string | symbol): void {
    this.#report(event, error)
  }

  // Once for each event, so that a broken listener does not flood the log.
  #report(event: string | symbol, error: unknown): void {
    const name = String(event)
    if (this.#reported.has(name)) {
      return
    }

    this.#reported.add(name)
    this.#log.warn(
      { err: error, event: name },
      `Schedule event listener for "${name}" threw; further throws from "${name}" are suppressed`,
    )
  }
}

const runChannel = channel(SCHEDULE_CHANNELS.run)

/** Tells the listeners and the channel about a run. */
export function publishRun(events: ScheduleEvents, run: JobRunEvent): void {
  if (runChannel.hasSubscribers) {
    runChannel.publish(run)
  }

  events.emit('run', run)
}
