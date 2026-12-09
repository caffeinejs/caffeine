import { Millisecond } from '@caffeinejs/std/duration'
import { Consumer } from '@platformatic/kafka'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultDeserializers, defaultKafkaClients, defaultSerializers } from './clients.js'
import { resolveConfig } from './config.js'

const config = resolveConfig(
  { brokers: '127.0.0.1:9092' },
  { serializers: defaultSerializers, deserializers: defaultDeserializers },
)

// The real library consumer, with only its `consume` watched: what matters is the options the adapter hands it.
const consumeWith = async (autocommit: boolean | number) => {
  const consume = vi.spyOn(Consumer.prototype, 'consume').mockResolvedValue({} as never)
  const client = defaultKafkaClients.createConsumer(config, 'clients-test')
  try {
    await client.consume({ topics: ['t'], autocommit, fallbackMode: 'earliest' })
  } finally {
    await client.close(true)
  }
  return consume
}

describe('defaultKafkaClients consumer', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hands the library a whole-millisecond autocommit interval, rounded up', async () => {
    const consume = await consumeWith(100.5 * Millisecond)

    expect(consume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autocommit: 101 }))
  })

  it('hands the library a boolean autocommit as given', async () => {
    const consume = await consumeWith(false)

    expect(consume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autocommit: false }))
  })
})
