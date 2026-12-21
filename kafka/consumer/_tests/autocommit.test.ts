import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaAckMode } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { ErrKafkaInvalidOption } from '../../errors.js'

// The two listeners of group "ac" each read with a consumer of their own, so they commit differently. Each handler has
// its own profile: its autocommit fails every start under an ack mode other than auto.

@KafkaHandler()
@Profile('ac')
class AcFirst {
  @KafkaListener({ topics: 'ac-a', groupID: 'ac', autocommit: 500 })
  onA(): void {}
}

@KafkaHandler()
@Profile('ac')
class AcSecond {
  @KafkaListener({ topics: 'ac-b', groupID: 'ac' })
  onB(): void {}
}

@KafkaHandler()
@Profile('ac-off')
class AcOff {
  @KafkaListener({ topics: 'ac-off', groupID: 'ac', autocommit: false })
  onOff(): void {}
}

async function startError(ackMode?: KafkaAckMode, profile = 'ac'): Promise<Error & { code?: string }> {
  const broker = new FakeBroker()
  const app = createApplication({ profiles: [profile] }).install(
    KafkaWithClients(broker.clients(), k => (ackMode === undefined ? k.brokers('b') : k.brokers('b').ackMode(ackMode))),
  )
  try {
    await app.run()
  } catch (error) {
    return error as Error & { code?: string }
  } finally {
    await app.close()
  }
  throw new Error('run() resolved, but autocommit under another ack mode must fail the start')
}

describe('listener autocommit', () => {
  it('starts listeners of one group with their own autocommit', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['ac'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').ackMode('auto')),
    )
    await app.run()

    expect(broker.consumes.map(c => [c.topics, c.autocommit])).toEqual(
      expect.arrayContaining([
        [['ac-a'], 500],
        [['ac-b'], undefined],
      ]),
    )
    expect(broker.consumes).toHaveLength(2)

    await app.close()
  })

  it.each(['record', 'manual'] as const)(
    'refuses autocommit under ackMode %s, where it would be silently ignored',
    async ackMode => {
      const error = await startError(ackMode === 'record' ? undefined : ackMode)

      expect(error).toBeInstanceOf(ErrKafkaInvalidOption)
      expect(error.code).toBe('ERR_KAFKA_INVALID_OPTION')
    },
  )

  it('refuses autocommit false under ackMode record too', async () => {
    const error = await startError(undefined, 'ac-off')

    expect(error).toBeInstanceOf(ErrKafkaInvalidOption)
    expect(error.code).toBe('ERR_KAFKA_INVALID_OPTION')
  })
})
