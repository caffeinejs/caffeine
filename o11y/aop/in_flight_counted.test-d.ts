import { reflect } from '@caffeinejs/di'
import type { Attributes } from '@opentelemetry/api'
import { expectTypeOf } from 'vitest'

import { InFlightCounted, type InFlightCountedOptions } from './in_flight_counted.js'

interface Order {
  readonly channel: string
  readonly items: readonly string[]
}

// Every class here only exists for the compiler: the file is type-checked, never run.
class Orders {
  @InFlightCounted({ name: 'shop.active_orders' })
  place(order: Order): void {
    void order
  }

  @InFlightCounted({ name: 'shop.active_orders', unit: '{order}' })
  cancel(order: Order): void {
    void order
  }

  // The callback takes the method's own parameters, or fewer of them.
  @InFlightCounted({
    name: 'shop.active_orders',
    attributes: (order, express) => {
      expectTypeOf(order).toEqualTypeOf<Order>()
      expectTypeOf(express).toEqualTypeOf<boolean | undefined>()
      return { 'shop.order.channel': order.channel }
    },
  })
  async ship(order: Order, express?: boolean): Promise<void> {
    void [order, express]
  }

  @InFlightCounted({ name: 'shop.active_orders', attributes: { 'shop.order.channel': 'web' } })
  echo<T>(value: T): T {
    return value
  }
}

// A decorator kept in a constant goes on any method whose parameters its callback can take.
const inFlight = InFlightCounted({ name: 'shop.active_orders' })
const inFlightOrder = InFlightCounted({
  name: 'shop.active_orders',
  attributes: (order: Order) => ({ 'shop.order.channel': order.channel }),
})
const inFlightText = InFlightCounted({ name: 'shop.active_orders', attributes: (id: string) => ({ id }) })
const inFlightRest = InFlightCounted({
  name: 'shop.active_orders',
  attributes: (...ids: string[]) => ({ 'shop.items': ids.length }),
})
const typed: InFlightCountedOptions<[id: string]> = { name: 'shop.active_orders', attributes: id => ({ id }) }
const inFlightByID = InFlightCounted(typed)

class Reused {
  @inFlight
  none(): void {}

  @inFlight
  async one(order: Order): Promise<void> {
    void order
  }

  @inFlightOrder
  more(order: Order, express: boolean): void {
    void [order, express]
  }

  @inFlightText
  text(id: string, units?: number): void {
    void [id, units]
  }

  @inFlightRest
  rest(...ids: string[]): void {
    void ids
  }

  @inFlightByID
  byID(id: string): void {
    void id
  }

  // @ts-expect-error the callback takes an order, not a string
  @inFlightOrder
  other(id: string): void {
    void id
  }

  // @ts-expect-error the callback takes an order, and the method has none
  @inFlightOrder
  fewer(): void {}

  // @ts-expect-error the argument may be missing
  @inFlightText
  optional(id?: string): void {
    void id
  }

  // @ts-expect-error every argument is text to the callback
  @inFlightRest
  restOfNumbers(id: number): void {
    void id
  }
}

// A parameter typed by the class is known by its constraint only.
class Repository<T extends Order> {
  @inFlightOrder
  save(order: T): void {
    void order
  }

  @inFlightOrder
  echo<O extends Order>(order: O): O {
    return order
  }

  // @ts-expect-error the callback takes a string, which the constraint does not promise
  @inFlightText
  text(order: T): void {
    void order
  }
}

class Refused {
  // @ts-expect-error the options are required
  @InFlightCounted()
  noOptions(): void {}

  // @ts-expect-error the name is required
  @InFlightCounted({})
  noName(): void {}

  // @ts-expect-error only the documented options exist
  @InFlightCounted({ name: 'shop.active_orders', value: () => 1 })
  unknownOption(): void {}

  // @ts-expect-error the unit is text
  @InFlightCounted({ name: 'shop.active_orders', unit: 1 })
  wrongUnit(): void {}

  // @ts-expect-error the callback takes the method's parameters
  @InFlightCounted({ name: 'shop.active_orders', attributes: (id: number) => ({ id }) })
  wrongParameter(order: Order): void {
    void order
  }

  // @ts-expect-error the attributes are an object, not a promise of one
  @InFlightCounted({ name: 'shop.active_orders', attributes: async () => ({ a: 1 }) })
  asyncAttributes(): void {}

  // @ts-expect-error a method only
  @InFlightCounted({ name: 'shop.active_orders' })
  field = 1
}

// Read back, the options do not say which parameters their callback takes: calling it needs a cast.
const read = reflect.get(Orders, InFlightCounted, 'ship')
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
