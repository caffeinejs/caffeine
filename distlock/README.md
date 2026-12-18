# @caffeinejs/distlock

Distributed locks for CaffeineJS applications. The backends are their own imports:
`@caffeinejs/distlock/backend/memory` for a single process, and `@caffeinejs/distlock/backend/redis` or
`@caffeinejs/distlock/backend/redisbun` for several.
OpenTelemetry instruments are under `@caffeinejs/distlock/observability/otel`.

```sh
npm install -E @caffeinejs/distlock
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Redis

`RedisLockBackend` runs on a client from `@redis/client`, an optional peer:

```ts
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import { createClient } from '@redis/client'

const client = createClient({ url: process.env.REDIS_URL, disableOfflineQueue: true })
client.on('error', () => {})
client.connect().catch(() => {})

const backend = new RedisLockBackend(client)
```

Listen for `error`: the client emits it each time the connection fails, and Node.js ends the process on an `error` event
nobody listens for.

`BunRedisLockBackend` runs on the client built into Bun. TypeScript needs `@types/bun`, an optional peer:

```ts
import { BunRedisLockBackend } from '@caffeinejs/distlock/backend/redisbun'
import { RedisClient } from 'bun'

const client = new RedisClient(process.env.REDIS_URL, { enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 })
client.connect().catch(() => {})

const backend = new BunRedisLockBackend(client)
```

Set `maxRetries`. By default Bun's client stops reconnecting after 20 attempts, about half a minute: from then on every
lock call fails, even once the server is back, until something calls `connect()` again.

With either client:

- Turn the offline queue off, as above. By default the client queues commands while the server is away, so a lock call
  waits instead of failing.
- Do not wait for `connect()`: it does not return while the server is down, so an application that awaits it does not
  start. Until the server answers, a lock call fails at once.
- Both backends use the same keys and scripts, so instances on Node.js and on Bun exclude each other.

## License

[MIT](LICENSE)
