import { errMessage } from '@caffeinejs/std/err'

export class ErrSchedule extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrSchedule'
    this.code = code
  }
}

/** Thrown when a job or an error handler is declared in a way that cannot work. */
export class ErrScheduleConfiguration extends ErrSchedule {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'ERR_SCHEDULE_CONFIGURATION', options)
    this.name = 'ErrScheduleConfiguration'
  }
}

/** Thrown when a job is triggered or rescheduled by a name no job has. */
export class ErrScheduleUnknownJob extends ErrSchedule {
  constructor(name: string, action: 'trigger' | 'reschedule' = 'trigger') {
    super(
      errMessage(`Cannot ${action} job "${name}": no job has that name`)
        .solutions(
          'Pass the name given to @Cron, @Every or Scheduler.add',
          'Decorate the class that declares the job with @ScheduledJobs',
        )
        .reference('@caffeinejs/schedule', ErrScheduleUnknownJob)
        .build(),
      'ERR_SCHEDULE_UNKNOWN_JOB',
    )
    this.name = 'ErrScheduleUnknownJob'
  }
}

/** Thrown when a run does not happen because the lock service failed. `cause` is what it threw. */
export class ErrScheduleLock extends ErrSchedule {
  constructor(name: string, options: ErrorOptions) {
    super(
      errMessage(`Cannot run job "${name}": its lock could not be taken`)
        .solutions('Check that the store of the lock service is reachable')
        .reference('@caffeinejs/schedule', ErrScheduleLock)
        .build(),
      'ERR_SCHEDULE_LOCK',
      options,
    )
    this.name = 'ErrScheduleLock'
  }
}

export function refused(message: string, solutions: readonly string[], cause?: unknown): ErrScheduleConfiguration {
  return new ErrScheduleConfiguration(
    errMessage(message)
      .solutions(...solutions)
      .reference('@caffeinejs/schedule', ErrScheduleConfiguration)
      .build(),
    cause === undefined ? undefined : { cause },
  )
}
