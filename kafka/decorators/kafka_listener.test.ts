import { describe, it, expect } from 'vitest'

import { KafkaHandler } from './kafka_handler.js'
import { KafkaListener } from './kafka_listener.js'
import { getHandlerListeners } from './registrar.js'

describe('@KafkaListener', () => {
  it('records a listener spec per decorated method', () => {
    @KafkaHandler()
    class OrdersConsumer {
      @KafkaListener({ topic: 'orders', groupId: 'orders-service' })
      onOrder() {}
    }

    const [spec, ...rest] = getHandlerListeners(OrdersConsumer)
    expect(rest).toHaveLength(0)
    expect(spec).toMatchObject({ handlerName: 'onOrder', topics: ['orders'], groupId: 'orders-service' })
  })

  it('supports multiple listener methods on one handler class', () => {
    @KafkaHandler()
    class MultiConsumer {
      @KafkaListener({ topic: 'a' })
      onA() {}

      @KafkaListener({ topics: ['b', 'c'], autocommit: false })
      onBC() {}
    }

    const specs = getHandlerListeners(MultiConsumer)
    expect(specs).toHaveLength(2)
    expect(specs.find(s => s.handlerName === 'onA')?.topics).toEqual(['a'])
    const bc = specs.find(s => s.handlerName === 'onBC')
    expect(bc?.topics).toEqual(['b', 'c'])
    expect(bc?.autocommit).toBe(false)
  })

  it('carries concurrency and maxBuffered in the spec, and leaves them unset otherwise', () => {
    @KafkaHandler()
    class TunedConsumer {
      @KafkaListener({ topic: 'a', concurrency: 4, maxBuffered: 200 })
      onA() {}

      @KafkaListener({ topic: 'b' })
      onB() {}
    }

    const specs = getHandlerListeners(TunedConsumer)
    const a = specs.find(s => s.handlerName === 'onA')
    const b = specs.find(s => s.handlerName === 'onB')
    expect([a?.concurrency, a?.maxBuffered]).toEqual([4, 200])
    expect([b?.concurrency, b?.maxBuffered]).toEqual([undefined, undefined])
  })

  it('carries batch in the spec as given, and leaves it unset otherwise', () => {
    @KafkaHandler()
    class BatchConsumer {
      @KafkaListener({ topic: 'a', batch: 10 })
      onA() {}

      @KafkaListener({ topic: 'b', batch: true })
      onB() {}

      @KafkaListener({ topic: 'c', batch: false })
      onC() {}

      @KafkaListener({ topic: 'd' })
      onD() {}
    }

    const batchOf = (name: string) => getHandlerListeners(BatchConsumer).find(s => s.handlerName === name)?.batch
    expect([batchOf('onA'), batchOf('onB'), batchOf('onC'), batchOf('onD')]).toEqual([10, true, false, undefined])
  })

  it('returns no specs for an undecorated class', () => {
    class Plain {}
    expect(getHandlerListeners(Plain)).toEqual([])
  })
})
