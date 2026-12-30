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
  #reported = false

  constructor(log: Logger) {
    super({ captureRejections: true })
    this.#log = log
  }

  // Once, so that a broken listener does not flood the log.
  override [captureRejectionSymbol](error: unknown): void {
    if (!this.#reported) {
      this.#reported = true
      this.#log.warn({ err: error }, 'A listener of the run event failed: its later failures are not logged')
    }
  }
}

const runChannel = channel(SCHEDULE_CHANNELS.run)

/** Tells the listeners and the channel about a run. */
export function publishRun(events: ScheduleEvents, run: JobRunEvent): void {
  if (runChannel.hasSubscribers) {
    runChannel.publish(run)
  }

  try {
    events.emit('run', run)
  } catch (error) {
    events[captureRejectionSymbol](error)
  }
}
