import type { Job } from 'bullmq'
import { expectTypeOf } from 'vitest'

import type { IJob } from './job_scope.js'

/** Only the types check it, so `npm run test:typecheck` is the test. */

// The type to inject the running job as is BullMQ's own.
expectTypeOf<IJob>().toEqualTypeOf<Job>()
