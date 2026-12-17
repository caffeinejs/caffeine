import type { SchemaIssue } from '@caffeinejs/application/schema'
import { errMessage } from '@caffeinejs/std/err'

/** Base error for the BullMQ integration. */
export class ErrBullMQ extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrBullMQ'
    this.code = code
  }
}

/** Thrown at start-up when an instance, a queue or a processor is set up in a way that cannot work. */
export class ErrBullMQConfiguration extends ErrBullMQ {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'ERR_BULLMQ_CONFIGURATION', options)
    this.name = 'ErrBullMQConfiguration'
  }
}

/**
 * Fails a job whose name its queue's contract does not declare, such as one added by a newer deployment. The job uses
 * its attempts like any failed one.
 */
export class ErrBullMQUnknownJob extends ErrBullMQ {
  constructor(queue: string, job: string) {
    super(
      errMessage(`Cannot run job "${job}" of queue "${queue}": the contract declares no such job`)
        .solutions(
          'Declare the job in the contract and give it a handler',
          'Or deploy the workers that know the job before the code that adds it',
        )
        .reference('@caffeinejs/bullmq', ErrBullMQUnknownJob)
        .build(),
      'ERR_BULLMQ_UNKNOWN_JOB',
    )
    this.name = 'ErrBullMQUnknownJob'
  }
}

/** Fails a job whose data its schema refuses, before the handler runs. The job uses its attempts like any failed one. */
export class ErrBullMQInvalidJobData extends ErrBullMQ {
  constructor(
    queue: string,
    job: string,
    /** What the schema refused. A message comes from the schema's library. */
    readonly issues: readonly SchemaIssue[],
  ) {
    const [first] = issues
    const detail = first === undefined ? '' : `: ${first.path === '' ? '' : `"${first.path}" `}${first.message}`
    super(
      errMessage(`Cannot run job "${job}" of queue "${queue}": its data does not match the schema${detail}`)
        .solutions('Add the job with the data its contract declares', 'Or change the schema to accept it')
        .reference('@caffeinejs/bullmq', ErrBullMQInvalidJobData)
        .build(),
      'ERR_BULLMQ_INVALID_JOB_DATA',
    )
    this.name = 'ErrBullMQInvalidJobData'
  }
}
