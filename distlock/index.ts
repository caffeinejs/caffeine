export { DistLockBackend, type LockLease } from './backend.js'
export type { DistLockBuilder } from './builder.js'
export {
  CaffeineDistLock,
  DistLock,
  type AcquireOptions,
  type Lock,
  type OnceOptions,
  type OnceResult,
} from './distlock.js'
export {
  ErrDistLock,
  ErrDistLockConfiguration,
  ErrLockFencingToken,
  ErrLockLost,
  ErrLockNotAcquired,
} from './errors.js'
export { DEFAULT_DIST_LOCK_OPTIONS, type DistLockConfig, type DistLockOptions } from './options.js'
export { DistributedLock, type DistLockConfigurer } from './plugin.js'
