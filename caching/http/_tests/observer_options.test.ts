import { CaffeineIoC } from '@caffeinejs/di'
import { Controller, ErrConfiguration, Get, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { MemoryHTTPCacheStore } from '../../store/memory/index.js'
import { CacheControl, CacheObserver, HTTPCaching, type CacheMissEvent } from '../index.js'

class MissCounter implements CacheObserver {
  readonly misses: CacheMissEvent[] = []

  onMiss(event: CacheMissEvent): void {
    this.misses.push(event)
  }
}

describe('HTTPCaching observer option', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  it('resolves a container-bound observer passed as a token', async () => {
    @Controller('/obs-opt-token')
    class TokenController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return { ok: true }
      }
    }
    void [TokenController]

    const container = new CaffeineIoC()
    container.bind(CacheObserver, t => t.toClass(MissCounter))

    const app = createWebApplication({ adapter: node(), container }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer(CacheObserver)),
    )
    close = () => app.close()
    await app.bootstrap()

    await app.request('/obs-opt-token/data')

    expect((app.container.get(CacheObserver) as MissCounter).misses).toHaveLength(1)
  })

  // Unlike `etagGenerator`, there is no default to fall back to: carrying on without the observer someone named
  // would only show up later, as a dashboard that stays empty.
  it('refuses to start when the observer token resolves to nothing', async () => {
    class UnboundObserver implements CacheObserver {
      onMiss(): void {}
    }

    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer(UnboundObserver)),
    )
    close = () => app.close()

    const failure = app.bootstrap()

    await expect(failure).rejects.toThrow(ErrConfiguration)
    await expect(failure).rejects.toThrow(
      'Cannot install HTTP caching: no binding registered for the given observer token',
    )
  })

  it('takes an observer from the plain options object too', async () => {
    @Controller('/obs-opt-object')
    class ObjectController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return { ok: true }
      }
    }
    void [ObjectController]

    const observer = new MissCounter()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching({ store: new MemoryHTTPCacheStore(), observer }),
    )
    close = () => app.close()
    await app.bootstrap()

    await app.request('/obs-opt-object/data')

    expect(observer.misses).toHaveLength(1)
  })
})
