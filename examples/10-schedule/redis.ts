import { Configuration, OnLifecycle, Provides, ProvidesAsync, token } from '@caffeinejs/di'
import { DistLockBackend } from '@caffeinejs/distlock'
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import { createClient, type RedisClientType } from '@redis/client'

const kRedis = token<RedisClientType>(Symbol('redis'))

/** Where the locks live. Every replica connects to the same Redis, so they all see the same locks. */
@Configuration()
export class RedisConfig {
  // Closed after the lock service has released its keys, because the lock service depends on it.
  @OnLifecycle({ destroy: client => client.close() })
  @ProvidesAsync(kRedis)
  async client(): Promise<RedisClientType> {
    const client: RedisClientType = createClient({
      url: process.env.REDIS_URL ?? 'redis://localhost:6379',
      disableOfflineQueue: true,
    })
    client.on('error', error => console.error('redis', error))

    // This script can do nothing without Redis, so it waits. A service should not: `connect()` keeps trying while the
    // server is down, and the service would not start.
    await client.connect()

    return client
  }

  // The name of a job is in its lock key. The prefix keeps this application's apart from those of others on this Redis.
  @Provides(DistLockBackend, [kRedis])
  backend(client: RedisClientType): DistLockBackend {
    return new RedisLockBackend(client, { prefix: 'example-schedule:' })
  }
}
