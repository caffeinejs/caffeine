import { createApplication } from '@caffeinejs/application'
import { stringDeserializer } from '@platformatic/kafka'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaAckMode } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'

// Kafka commits per group and partition, so these two listeners of group "ac" cannot commit differently. They live
// in their own file because every app built here runs them, and their conflict fails every start. Their deserializers
// differ, so they run on two consumers: the conflict is per Kafka group id, not per consumer.

@KafkaHandler()
class AcFirst {
  @KafkaListener({ topic: 'ac-a', groupId: 'ac', autocommit: 500 })
  onA(): void {}
}

@KafkaHandler()
class AcSecond {
  @KafkaListener({ topic: 'ac-b', groupId: 'ac', deserializers: { value: stringDeserializer } })
  onB(): void {}
}

async function startError(ackMode?: KafkaAckMode): Promise<Error & { code?: string }> {
  const broker = new FakeBroker()
  const app = createApplication({}).install(
    KafkaWithClients(broker.clients(), k => (ackMode === undefined ? k.brokers('b') : k.brokers('b').ackMode(ackMode))),
  )
  try {
    await app.run()
  } catch (error) {
    return error as Error & { code?: string }
  } finally {
    await app.close()
  }
  throw new Error('run() resolved, but a conflicting autocommit must fail the start')
}

const firstLine = (error: Error) => error.message.split('\n')[0]

describe('listener autocommit', () => {
  it('refuses to start when listeners of one group disagree on autocommit', async () => {
    const error = await startError('auto')

    expect(error.code).toBe('ERR_KAFKA_AUTOCOMMIT_CONFLICT')
    // Either listener can be met first; both diagnostics name the group, both listeners and both values.
    expect([
      'Cannot start Kafka listener "onB": its autocommit unset differs from 500 on listener "onA" in group "ac"',
      'Cannot start Kafka listener "onA": its autocommit 500 differs from unset on listener "onB" in group "ac"',
    ]).toContain(firstLine(error))
  })

  it.each(['record', 'manual'] as const)(
    'refuses autocommit under ackMode %s, where it would be silently ignored',
    async ackMode => {
      const error = await startError(ackMode === 'record' ? undefined : ackMode)

      expect(error.code).toBe('ERR_KAFKA_AUTOCOMMIT_CONFLICT')
      expect(firstLine(error)).toBe(
        `Cannot start Kafka listener "onA": autocommit is set but the ack mode is "${ackMode}"`,
      )
    },
  )
})
