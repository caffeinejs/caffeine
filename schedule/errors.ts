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

/** Thrown when a job is triggered by a name no job has. */
export class ErrScheduleUnknownJob extends ErrSchedule {
  constructor(name: string) {
    super(
      errMessage(`Cannot trigger job "${name}": no job has that name`)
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

export function refused(message: string, solutions: readonly string[], cause?: unknown): ErrScheduleConfiguration {
  return new ErrScheduleConfiguration(
    errMessage(message)
      .solutions(...solutions)
      .reference('@caffeinejs/schedule', ErrScheduleConfiguration)
      .build(),
    cause === undefined ? undefined : { cause },
  )
}
