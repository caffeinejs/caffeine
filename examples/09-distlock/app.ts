import { DistributedLock, DistLockBackend } from '@caffeinejs/distlock'
import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'

// Importing a file registers its decorated classes, and each application builds its own instances of them.
import './redis.js'
import './reports.js'
import './stock.js'
import './stock.table.js'

/** The shop. Every replica runs this same application. */
export function createApp() {
  return createWebApplication({ adapter: node() }).install(DistributedLock(d => d.backend(DistLockBackend)))
}
