export { DistLockBackend, type LockLease } from './backend.js'
export type { DistLockBuilder } from './builder.js'
export type { LockClock } from './clock.js'
export {
  CaffeineDistLock,
  DistLock,
  IDistLock,
  type AcquireOptions,
  type Lock,
  type OnceOptions,
  type OnceResult,
} from './distlock.js'
export type { Election, LeadOptions } from './election.js'
export {
  ErrDistLock,
  ErrDistLockConfiguration,
  ErrLockBackendTimeout,
  ErrLockFencingToken,
  ErrLockLost,
  ErrLockNotAcquired,
  type LockBackendOperation,
} from './errors.js'
export { DEFAULT_DIST_LOCK_OPTIONS, type DistLockConfig, type DistLockOptions } from './options.js'
export { DistributedLock, type DistLockConfigurer } from './plugin.js'
