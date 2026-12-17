import { describe, expect, it, vi } from 'vitest'

import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import { type HandlerObject, Handlers } from './handlers.js'

@KafkaHandler()
class DefaultHandler {
  @KafkaListener({ topic: 'h-default', groupId: 'h' })
  on(): void {}
}

@KafkaHandler({ instance: 'h-orders' })
class OrdersHandler {
  @KafkaListener({ topic: 'h-orders', groupId: 'h' })
  on(): void {}
}

@KafkaHandler()
class IdleHandler {}

const object = (target: object): HandlerObject => target as HandlerObject

describe('Handlers', () => {
  it('holds only the handlers of its instance, one that names none belonging to the default instance', () => {
    const fallback = object(new DefaultHandler())
    const orders = object(new OrdersHandler())

    const ofDefault = [...new Handlers('default', {}, () => [fallback, orders])]
    const ofOrders = [...new Handlers('h-orders', {}, () => [fallback, orders])]

    expect(ofDefault.map(handler => handler.target)).toEqual([fallback])
    expect(ofDefault[0]!.target).toBe(fallback)
    expect(ofDefault[0]!.listeners.map(listener => listener.topics)).toEqual([['h-default']])
    expect(ofOrders).toHaveLength(1)
    expect(ofOrders[0]!.target).toBe(orders)
    expect(ofOrders[0]!.listeners.map(listener => listener.topics)).toEqual([['h-orders']])
  })

  it('holds a handler that declares no listener, with none to call', () => {
    const idle = object(new IdleHandler())

    expect([...new Handlers('default', {}, () => [idle])]).toStrictEqual([{ target: idle, listeners: [] }])
  })

  it('is empty without handlers', () => {
    expect([...new Handlers('default', {}, () => [])]).toEqual([])
  })

  it('looks its handlers up on the first read, and once', () => {
    const find = vi.fn(() => [object(new DefaultHandler())])
    const handlers = new Handlers('default', {}, find)
    expect(find).toHaveBeenCalledTimes(0)

    const [first] = [...handlers]
    const [second] = [...handlers]

    expect(find).toHaveBeenCalledTimes(1)
    expect(first!.listeners).toHaveLength(1)
    expect(second).toBe(first)
  })
})
