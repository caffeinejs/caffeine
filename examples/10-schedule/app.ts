import { createApplication } from '@caffeinejs/application'
import { DistLock, DistLockBackend, DistributedLock } from '@caffeinejs/distlock'
import { Schedule } from '@caffeinejs/schedule'

// Importing a file registers its decorated classes, and each application builds its own instances of them.
import './jobs.js'
import './redis.js'

/** The shop. Every replica runs this same application. */
export function createApp() {
  return createApplication()
    .install(DistributedLock(d => d.backend(DistLockBackend)))
    .install(Schedule(s => s.lock(DistLock)))
}
