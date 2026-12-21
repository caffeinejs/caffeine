import { Scopes } from '@caffeinejs/di'
import { describe, expect, it, vi } from 'vitest'

import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import { type HandlerObject, type HandlerRef, Handlers } from './handlers.js'

@KafkaHandler()
class DefaultHandler {
  @KafkaListener({ topics: 'h-default', groupID: 'h' })
  on(): void {}
}

@KafkaHandler({ instance: 'h-orders' })
class OrdersHandler {
  @KafkaListener({ topics: 'h-orders', groupID: 'h' })
  on(): void {}
}

@KafkaHandler()
class IdleHandler {}

const object = (target: object): HandlerObject => target as HandlerObject
const ref = (target: HandlerObject): HandlerRef => ({
  type: target.constructor,
  scopeID: Scopes.SINGLETON,
  provider: { get: () => target },
})

describe('Handlers', () => {
  it('holds only the handlers of its instance, one that names none belonging to the default instance', () => {
    const fallback = object(new DefaultHandler())
    const orders = object(new OrdersHandler())

    const ofDefault = [...new Handlers('default', {}, () => [ref(fallback), ref(orders)])]
    const ofOrders = [...new Handlers('h-orders', {}, () => [ref(fallback), ref(orders)])]

    expect(ofDefault.map(handler => handler.provider.get())).toEqual([fallback])
    expect(ofDefault[0]!.provider.get()).toBe(fallback)
    expect(ofDefault[0]!.listeners.map(listener => listener.topics)).toEqual([['h-default']])
    expect(ofOrders).toHaveLength(1)
    expect(ofOrders[0]!.provider.get()).toBe(orders)
    expect(ofOrders[0]!.listeners.map(listener => listener.topics)).toEqual([['h-orders']])
  })

  it('holds a handler that declares no listener, with none to call', () => {
    const idle = object(new IdleHandler())

    const handlers = [...new Handlers('default', {}, () => [ref(idle)])]

    expect(handlers).toHaveLength(1)
    expect(handlers[0]!.provider.get()).toBe(idle)
    expect(handlers[0]!.listeners).toEqual([])
  })

  it('reads the instance and the listeners from the class, whatever object the provider gives', () => {
    const plain: HandlerObject = {}
    const orders: HandlerRef = {
      type: OrdersHandler,
      scopeID: Scopes.SINGLETON,
      provider: { get: () => plain },
    }

    const handlers = [...new Handlers('h-orders', {}, () => [orders])]

    expect(handlers).toHaveLength(1)
    expect(handlers[0]!.listeners.map(listener => listener.topics)).toEqual([['h-orders']])
    expect(handlers[0]!.provider.get()).toBe(plain)
  })

  it('is empty without handlers', () => {
    expect([...new Handlers('default', {}, () => [])]).toEqual([])
  })

  it('looks its handlers up on the first read, and once', () => {
    const find = vi.fn(() => [ref(object(new DefaultHandler()))])
    const handlers = new Handlers('default', {}, find)
    expect(find).toHaveBeenCalledTimes(0)

    const [first] = [...handlers]
    const [second] = [...handlers]

    expect(find).toHaveBeenCalledTimes(1)
    expect(first!.listeners).toHaveLength(1)
    expect(second).toBe(first)
  })
})
