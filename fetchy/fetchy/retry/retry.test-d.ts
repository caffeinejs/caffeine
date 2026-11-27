import { Second } from '@caffeinejs/std/duration'

import { exponential, Retry } from './index.js'

// `backoff` takes an exact Duration or a function of the failed attempt, such as a jittered exponential().
Retry({ backoff: 1 * Second })
Retry({ backoff: attempt => attempt * Second })
Retry({ backoff: exponential({ jitter: 0.2 }) })

// `false` states the opt-out of the idempotency key; `true` would read as "on" without naming a header.
Retry({ idempotencyKeyHeader: false })
Retry({ idempotencyKeyHeader: 'idempotency-key' })
// @ts-expect-error a key header is a name or false
Retry({ idempotencyKeyHeader: true })

// The renamed options leave no alias behind.
// @ts-expect-error `limit` is now `maxAttempts`
Retry({ limit: 3 })

// @ts-expect-error shouldRetry answers true, false or undefined
Retry({ shouldRetry: () => 'yes' })
