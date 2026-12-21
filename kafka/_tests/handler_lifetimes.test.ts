import { createApplication } from '@caffeinejs/application'
import { ErrOutOfScope, Keys, Lazy, Lifetime, type OnDestroy, Profile, Scopes } from '@caffeinejs/di'
import { beforeEach, describe, expect, it } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../broker.testkit.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import { ErrKafkaInvalidHandlerLifetime } from '../errors.js'

/** A handler that tells which object received each record, and whether that object was destroyed by then. */
class Recorder implements OnDestroy {
  destroyed = false

  onDestroy(): void {
    this.destroyed = true
  }

  record(): void {
    calls.push({ handler: this, destroyed: this.destroyed })
    waits[calls.length - 1]?.resolve()
  }
}

let calls: Array<{ handler: Recorder; destroyed: boolean }>
let waits: Array<ReturnType<typeof deferred<void>>>

beforeEach(() => {
  calls = []
  waits = [deferred(), deferred()]
})

@KafkaHandler()
@Lifetime(Scopes.TRANSIENT)
@Profile('lt-transient-below')
class TransientBelowConsumer {
  @KafkaListener({ topics: 'lt', groupID: 'lt' })
  on(): void {}
}

@Lifetime(Scopes.TRANSIENT)
@KafkaHandler()
@Profile('lt-transient-above')
class TransientAboveConsumer {
  @KafkaListener({ topics: 'lt', groupID: 'lt' })
  on(): void {}
}

@KafkaHandler()
@Profile('lt-default')
class DefaultConsumer extends Recorder {
  @KafkaListener({ topics: 'lt', groupID: 'lt' })
  on(): void {
    this.record()
  }
}

@KafkaHandler()
@Lifetime(Scopes.REFRESH)
@Profile('lt-refresh')
class RefreshConsumer extends Recorder {
  @KafkaListener({ topics: 'lt', groupID: 'lt' })
  on(): void {
    this.record()
  }
}

@KafkaHandler()
@Lifetime(Scopes.REFRESH)
@Profile('lt-refresh-batch')
class RefreshBatchConsumer extends Recorder {
  @KafkaListener({ topics: 'lt', groupID: 'lt', batch: true })
  on(): void {
    this.record()
  }
}

@KafkaHandler()
@Lifetime(Scopes.REQUEST)
@Profile('lt-request')
class RequestConsumer extends Recorder {
  @KafkaListener({ topics: 'lt', groupID: 'lt' })
  on(): void {
    this.record()
  }
}

const boom = new Error('cannot build the handler')

@KafkaHandler()
@Lazy()
@Lifetime(Scopes.REFRESH)
@Profile('lt-refresh-failing')
class FailingRefreshConsumer {
  constructor() {
    throw boom
  }

  @KafkaListener({ topics: 'lt', groupID: 'lt' })
  on(): void {}
}

describe("a handler's lifetime", () => {
  it.each(['lt-transient-below', 'lt-transient-above'])(
    'refuses a transient one at bootstrap() (%s)',
    async profile => {
      const app = createApplication({ profiles: [profile] }).install(
        KafkaWithClients(new FakeBroker().clients(), k => k.brokers('b')),
      )

      await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrKafkaInvalidHandlerLifetime)

      await app.close()
    },
  )

  it("refuses a handler that names none when the container's default is transient", async () => {
    const app = createApplication({
      profiles: ['lt-default'],
      container: { defaultScopeID: Scopes.TRANSIENT },
    }).install(KafkaWithClients(new FakeBroker().clients(), k => k.brokers('b')))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrKafkaInvalidHandlerLifetime)

    await app.close()
  })

  it.each([
    ['names the refresh scope', 'lt-refresh', Scopes.SINGLETON],
    ['names the refresh scope and takes batches', 'lt-refresh-batch', Scopes.SINGLETON],
    ["takes it from the container's default", 'lt-default', Scopes.REFRESH],
  ])('hands a record to the new object after a refresh, when it %s', async (_how, profile, defaultScopeID) => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: [profile], container: { defaultScopeID } }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b')),
    )
    await app.run()

    broker.produce({ topic: 'lt', value: 'a' })
    await waits[0]!.promise
    await app.container.refresher.refresh()
    broker.produce({ topic: 'lt', value: 'b' })
    await waits[1]!.promise
    await app.close()

    expect(calls).toHaveLength(2)
    expect(calls[1]!.handler).not.toBe(calls[0]!.handler)
    expect(calls.map(call => call.destroyed)).toEqual([false, false])
  })

  it('fails run() when a lazy refresh-scoped handler cannot be built', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['lt-refresh-failing'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b')),
    )
    await app.bootstrap()

    await expect(app.run()).rejects.toBe(boom)
    expect(broker.consumes).toEqual([])

    await app.close()
  })

  it('gives each record its own object in the request scope that wrap() opens', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['lt-request'] })
    app.install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .wrap((_event, fn) => app.container.get(Keys.kRequestScopeManager).run(fn) as ReturnType<typeof fn>),
      ),
    )
    await app.run()

    broker.produce({ topic: 'lt', value: 'a' })
    await waits[0]!.promise
    broker.produce({ topic: 'lt', value: 'b' })
    await waits[1]!.promise
    await app.close()

    expect(calls).toHaveLength(2)
    expect(calls[1]!.handler).not.toBe(calls[0]!.handler)
  })

  it('fails every record of a request-scoped handler when nothing opens a request scope', async () => {
    const broker = new FakeBroker()
    const failed = deferred<unknown>()
    const app = createApplication({ profiles: ['lt-request'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').onFailure(failure => failed.resolve(failure.error))),
    )
    await app.run()

    broker.produce({ topic: 'lt', value: 'a' })
    const error = await failed.promise
    await app.close()

    expect(error).toBeInstanceOf(ErrOutOfScope)
    expect(calls).toEqual([])
  })
})
