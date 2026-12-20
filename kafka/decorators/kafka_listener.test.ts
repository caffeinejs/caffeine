import { $t } from '@caffeinejs/application/schema'
import { describe, it, expect } from 'vitest'

import { ErrKafkaListenerConfiguration } from '../errors.js'
import { KafkaHandler } from './kafka_handler.js'
import { KafkaListener, type KafkaListenerOptions } from './kafka_listener.js'
import { getHandlerListeners } from './registrar.js'

const Order = $t.Object({ qty: $t.Integer() })
const Other = $t.Object({ id: $t.String() })

describe('@KafkaListener', () => {
  it('records a listener spec per decorated method', () => {
    @KafkaHandler()
    class OrdersConsumer {
      @KafkaListener({ topic: 'orders', groupId: 'orders-service' })
      onOrder() {}
    }

    const [spec, ...rest] = getHandlerListeners(OrdersConsumer, {})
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

    const specs = getHandlerListeners(MultiConsumer, {})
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

    const specs = getHandlerListeners(TunedConsumer, {})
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

    const batchOf = (name: string) => getHandlerListeners(BatchConsumer, {}).find(s => s.handlerName === name)?.batch
    expect([batchOf('onA'), batchOf('onB'), batchOf('onC'), batchOf('onD')]).toEqual([10, true, false, undefined])
  })

  it('carries schema in the spec as given, and leaves it unset otherwise', () => {
    @KafkaHandler()
    class SchemaConsumer {
      @KafkaListener({ topic: 'a', schema: { value: Order } })
      onA() {}

      @KafkaListener({ topic: 'b' })
      onB() {}
    }

    const schemaOf = (name: string) => getHandlerListeners(SchemaConsumer, {}).find(s => s.handlerName === name)?.schema
    expect(schemaOf('onA')?.value).toBe(Order)
    expect(schemaOf('onB')).toBe(undefined)
  })

  it('carries schema.tombstones in the spec, and leaves it unset otherwise', () => {
    @KafkaHandler()
    class TombstoneConsumer {
      @KafkaListener({ topic: 'a', schema: { value: Order, tombstones: true } })
      onA() {}

      @KafkaListener({ topic: 'b', schema: { value: Order } })
      onB() {}
    }

    const tombstonesOf = (name: string) =>
      getHandlerListeners(TombstoneConsumer, {}).find(s => s.handlerName === name)?.schema?.tombstones
    expect(tombstonesOf('onA')).toBe(true)
    expect(tombstonesOf('onB')).toBe(undefined)
  })

  it('keeps the options each class was given when the object is reused', () => {
    const options: KafkaListenerOptions = { topic: 'first', schema: { value: Order } }
    const topics = ['x']

    @KafkaHandler()
    class First {
      @KafkaListener(options)
      onFirst() {}
    }
    options.topic = 'second'
    options.schema!.value = Other

    @KafkaHandler()
    class Second {
      @KafkaListener(options)
      onSecond() {}
    }

    @KafkaHandler()
    class Listed {
      @KafkaListener({ topics })
      onListed() {}
    }
    topics.push('y')

    expect(getHandlerListeners(First, {})[0]?.topics).toEqual(['first'])
    expect(getHandlerListeners(Second, {})[0]?.topics).toEqual(['second'])
    expect(getHandlerListeners(Listed, {})[0]?.topics).toEqual(['x'])
    expect(getHandlerListeners(First, {})[0]?.schema?.value).toBe(Order)
  })

  it('keeps the options each class had when it was decorated, with one decorator applied twice', () => {
    const options: KafkaListenerOptions = { topic: 'orders', groupId: 'first' }
    const listen = KafkaListener(options)

    @KafkaHandler()
    class First {
      @listen
      onFirst() {}
    }
    options.groupId = 'second'

    @KafkaHandler()
    class Second {
      @listen
      onSecond() {}
    }

    expect(getHandlerListeners(First, {})[0]?.groupId).toBe('first')
    expect(getHandlerListeners(Second, {})[0]?.groupId).toBe('second')
  })

  it('reads the options a class provides through getters', () => {
    let schemaReads = 0

    class Options implements KafkaListenerOptions {
      get topic() {
        return 'orders'
      }

      get schema() {
        schemaReads++
        return { value: Order }
      }

      get groupId() {
        return 'orders-service'
      }
    }

    @KafkaHandler()
    class GetterConsumer {
      @KafkaListener(new Options())
      onOrder() {}
    }

    const [spec] = getHandlerListeners(GetterConsumer, {})
    expect([spec?.topics, spec?.groupId]).toEqual([['orders'], 'orders-service'])
    expect(schemaReads).toBe(1)
    expect(spec?.schema?.value).toBe(Order)
  })

  it('takes every option a callback writes', () => {
    const deserializers = { value: (data?: Buffer) => data }

    @KafkaHandler()
    class CallbackConsumer {
      @KafkaListener<{ tuning: { concurrency: number; maxBuffered: number } }>((o, { config }) => {
        o.topic = 'orders'
        o.groupId = 'orders-service'
        o.autocommit = false
        o.deserializers = deserializers
        o.concurrency = config.tuning.concurrency
        o.maxBuffered = config.tuning.maxBuffered
        o.batch = 10
        o.schema = { value: Order }
      })
      onOrder() {}
    }

    const config = { tuning: { concurrency: 4, maxBuffered: 200 } }
    const [spec] = getHandlerListeners(CallbackConsumer, config)
    expect(spec).toMatchObject({
      topics: ['orders'],
      groupId: 'orders-service',
      autocommit: false,
      concurrency: 4,
      maxBuffered: 200,
      batch: 10,
    })
    expect(spec?.deserializers).toBe(deserializers)
    expect(spec?.schema?.value).toBe(Order)
  })

  it('lets the decorator written first win where two on one method set the same option', () => {
    @KafkaHandler()
    class StackedConsumer {
      @KafkaListener(o => {
        o.topic = 'from-callback'
        o.groupId = 'first'
      })
      @KafkaListener({ topic: 'from-options', groupId: 'second', concurrency: 2 })
      onOrder() {}
    }

    const [spec, ...rest] = getHandlerListeners(StackedConsumer, {})
    expect(rest).toEqual([])
    expect(spec?.topics).toEqual(['from-options', 'from-callback'])
    expect([spec?.groupId, spec?.concurrency]).toEqual(['first', 2])
  })

  it('reports the callback that threw on a method named by a symbol', () => {
    const onOrder = Symbol('onOrder')
    const boom = new Error('the callback failed')

    @KafkaHandler()
    class SymbolConsumer {
      @KafkaListener(() => {
        throw boom
      })
      [onOrder]() {}
    }

    let error: unknown
    try {
      getHandlerListeners(SymbolConsumer, {})
    } catch (thrown) {
      error = thrown
    }
    expect(error).toBeInstanceOf(ErrKafkaListenerConfiguration)
    expect((error as ErrKafkaListenerConfiguration).cause).toBe(boom)
  })

  it('returns no specs for an undecorated class', () => {
    class Plain {}
    expect(getHandlerListeners(Plain, {})).toEqual([])
  })
})
