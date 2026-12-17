# @caffeinejs/distlock

Distributed locks for CaffeineJS applications. The backends are their own imports:
`@caffeinejs/distlock/backend/memory` for a single process and `@caffeinejs/distlock/backend/redis` for several.
OpenTelemetry instruments are under `@caffeinejs/distlock/observability/otel`.

```sh
npm install -E @caffeinejs/distlock
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Redis

`RedisLockBackend` takes the application's client, from `createClient()` of `@redis/client` or Bun's own:

```ts
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import { RedisClient } from 'bun'

const client = new RedisClient(process.env.REDIS_URL, { enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 })
client.connect().catch(() => {})

const backend = new RedisLockBackend(client)
```

Do not wait for `connect()`: it stays pending while the server is down, so an application that awaits it does not start.
Until the server answers, a lock call fails at once.

Set both options on Bun's client. By default it queues commands while the server is away, so a lock call waits instead of
failing. It also stops reconnecting after 20 attempts, about half a minute: from then on every lock call fails, even once
the server is back, until something calls `connect()` again.

## License

[MIT](LICENSE)
