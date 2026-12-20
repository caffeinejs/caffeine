import { Lifetime } from '@caffeinejs/di'

import { JobScope } from '../job_scope.js'

/**
 * Gives a component one instance per job, shared by the processor and everything the job resolves, and destroyed when
 * the job ends. The same as `@Lifetime(JobScope)`: see {@link JobScope} for the rules.
 *
 * @example
 * ```ts
 * @Injectable()
 * @JobScoped()
 * class Mailbox {}
 *
 * @QueueProcessor(Emails, [Mailbox])
 * @JobScoped()
 * class EmailProcessor {
 *   constructor(private readonly mailbox: Mailbox) {}
 * }
 * ```
 */
export function JobScoped() {
  return Lifetime(JobScope)
}
