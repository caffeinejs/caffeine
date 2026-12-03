import { reflect } from '@caffeinejs/di'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import type { Attributes } from '@opentelemetry/api'
import { expectTypeOf } from 'vitest'

import { Timed, type TimedOptions } from './timed.js'

interface Order {
  readonly channel: string
  readonly items: readonly string[]
}

// Every class here only exists for the compiler: the file is type-checked, never run.
class Orders {
  @Timed({ name: 'shop.order.duration' })
  place(order: Order): void {
    void order
  }

  @Timed({ name: 'shop.order.latency', durationBuckets: [10 * Millisecond, 1 * Second] })
  cancel(order: Order): void {
    void order
  }

  // The callback takes the method's own parameters, or fewer of them.
  @Timed({
    name: 'shop.order.duration',
    attributes: (order, express) => {
      expectTypeOf(order).toEqualTypeOf<Order>()
      expectTypeOf(express).toEqualTypeOf<boolean | undefined>()
      return { 'shop.order.channel': order.channel }
    },
  })
  async ship(order: Order, express?: boolean): Promise<void> {
    void [order, express]
  }

  @Timed({ name: 'shop.order.duration', attributes: { 'shop.order.channel': 'web' } })
  echo<T>(value: T): T {
    return value
  }
}

// A decorator kept in a constant goes on any method whose parameters its callback can take.
const timed = Timed({ name: 'shop.order.duration' })
const timedOrder = Timed({
  name: 'shop.order.duration',
  attributes: (order: Order) => ({ 'shop.order.channel': order.channel }),
})
const timedText = Timed({ name: 'shop.order.duration', attributes: (id: string) => ({ id }) })
const timedRest = Timed({
  name: 'shop.order.duration',
  attributes: (...ids: string[]) => ({ 'shop.items': ids.length }),
})
const typed: TimedOptions<[id: string]> = { name: 'shop.order.duration', attributes: id => ({ id }) }
const timedByID = Timed(typed)

class Reused {
  @timed
  none(): void {}

  @timed
  async one(order: Order): Promise<void> {
    void order
  }

  @timedOrder
  more(order: Order, express: boolean): void {
    void [order, express]
  }

  @timedText
  text(id: string, units?: number): void {
    void [id, units]
  }

  @timedRest
  rest(...ids: string[]): void {
    void ids
  }

  @timedByID
  byID(id: string): void {
    void id
  }

  // @ts-expect-error the callback takes an order, not a string
  @timedOrder
  other(id: string): void {
    void id
  }

  // @ts-expect-error the callback takes an order, and the method has none
  @timedOrder
  fewer(): void {}

  // @ts-expect-error the argument may be missing
  @timedText
  optional(id?: string): void {
    void id
  }

  // @ts-expect-error every argument is text to the callback
  @timedRest
  restOfNumbers(id: number): void {
    void id
  }
}

// A parameter typed by the class is known by its constraint only.
class Repository<T extends Order> {
  @timedOrder
  save(order: T): void {
    void order
  }

  @timedOrder
  echo<O extends Order>(order: O): O {
    return order
  }

  // @ts-expect-error the callback takes a string, which the constraint does not promise
  @timedText
  text(order: T): void {
    void order
  }
}

class Refused {
  // @ts-expect-error the options are required
  @Timed()
  noOptions(): void {}

  // @ts-expect-error the name is required
  @Timed({})
  noName(): void {}

  // @ts-expect-error only the documented options exist
  @Timed({ name: 'shop.order.duration', unit: 'ms' })
  unknownOption(): void {}

  // @ts-expect-error a boundary is a Duration
  @Timed({ name: 'shop.order.duration', durationBuckets: ['10ms'] })
  wrongBuckets(): void {}

  // @ts-expect-error the callback takes the method's parameters
  @Timed({ name: 'shop.order.duration', attributes: (id: number) => ({ id }) })
  wrongParameter(order: Order): void {
    void order
  }

  // @ts-expect-error the attributes are an object, not a promise of one
  @Timed({ name: 'shop.order.duration', attributes: async () => ({ a: 1 }) })
  asyncAttributes(): void {}

  // @ts-expect-error a method only
  @Timed({ name: 'shop.order.duration' })
  field = 1
}

// Read back, the options do not say which parameters their callback takes: calling it needs a cast.
const read = reflect.get(Orders, Timed, 'ship')
expectTypeOf(read?.name).toEqualTypeOf<string | undefined>()
if (typeof read?.attributes === 'function') {
  // @ts-expect-error the callback takes an order
  read.attributes(42)
  // @ts-expect-error the callback takes an order
  const bare: () => Attributes = read.attributes
  void [
    bare,
    read.attributes as () => Attributes,
    read.attributes as (order: Order, units: number) => Attributes,
    read.attributes as (...orders: Order[]) => Attributes,
  ]
  expectTypeOf(
    (read.attributes as (order: Order) => Attributes)({ channel: 'web', items: [] }),
  ).toEqualTypeOf<Attributes>()
}

void [Orders, Reused, Repository, Refused]
