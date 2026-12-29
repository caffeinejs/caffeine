import { Lifetime } from '@caffeinejs/di'

import { JobScope } from '../job_scope.js'

/**
 * Gives a component one instance per job, shared by the processor and everything the job resolves, and destroyed when
 * the job ends. The same as `@Lifetime(JobScope)`.
 */
export function JobScoped() {
  return Lifetime(JobScope)
}
