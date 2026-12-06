import { reflect } from '@caffeinejs/di'
import type { Attributes } from '@opentelemetry/api'
import { expectTypeOf } from 'vitest'

import { Traced, type TracedOptions } from './traced.js'

interface Order {
  readonly channel: string
  readonly items: readonly string[]
}

// Every class here only exists for the compiler: the file is type-checked, never run.
class Orders {
  @Traced()
  place(order: Order): void {
    void order
  }

  @Traced({})
  cancel(order: Order): void {
    void order
  }

  // The callback takes the method's own parameters, or fewer of them.
  @Traced({
    name: 'orders.ship',
    attributes: (order, express) => {
      expectTypeOf(order).toEqualTypeOf<Order>()
      expectTypeOf(express).toEqualTypeOf<boolean | undefined>()
      return { 'shop.order.channel': order.channel }
    },
  })
  async ship(order: Order, express?: boolean): Promise<void> {
    void [order, express]
  }

  @Traced({ attributes: { 'shop.order.channel': 'web' } })
  echo<T>(value: T): T {
    return value
  }
}

// A decorator kept in a constant goes on any method whose parameters its callback can take.
const traced = Traced()
const tracedOrder = Traced({ attributes: (order: Order) => ({ 'shop.order.channel': order.channel }) })
const tracedText = Traced({ attributes: (id: string) => ({ id }) })
const tracedRest = Traced({ attributes: (...ids: string[]) => ({ 'shop.items': ids.length }) })
const typed: TracedOptions<[id: string]> = { attributes: id => ({ id }) }
const tracedByID = Traced(typed)

class Reused {
  @traced
  none(): void {}

  @traced
  async one(order: Order): Promise<void> {
    void order
  }

  @tracedOrder
  more(order: Order, express: boolean): void {
    void [order, express]
  }

  @tracedText
  text(id: string, units?: number): void {
    void [id, units]
  }

  @tracedRest
  rest(...ids: string[]): void {
    void ids
  }

  @tracedByID
  byID(id: string): void {
    void id
  }

  // @ts-expect-error the callback takes an order, not a string
  @tracedOrder
  other(id: string): void {
    void id
  }

  // @ts-expect-error the callback takes an order, and the method has none
  @tracedOrder
  fewer(): void {}

  // @ts-expect-error the argument may be missing
  @tracedText
  optional(id?: string): void {
    void id
  }

  // @ts-expect-error every argument is text to the callback
  @tracedRest
  restOfNumbers(id: number): void {
    void id
  }
}

// A parameter typed by the class is known by its constraint only.
class Repository<T extends Order> {
  @tracedOrder
  save(order: T): void {
    void order
  }

  @tracedOrder
  echo<O extends Order>(order: O): O {
    return order
  }

  // @ts-expect-error the callback takes a string, which the constraint does not promise
  @tracedText
  text(order: T): void {
    void order
  }
}

class Refused {
  // @ts-expect-error the options are an object: the span's name goes in `name`
  @Traced('orders.place')
  nameAsText(): void {}

  // @ts-expect-error the kind is a SpanKind
  @Traced({ kind: 'client' })
  wrongKind(): void {}

  // @ts-expect-error only the documented options exist
  @Traced({ tags: {} })
  unknownOption(): void {}

  // @ts-expect-error the callback takes the method's parameters
  @Traced({ attributes: (id: number) => ({ id }) })
  wrongParameter(order: Order): void {
    void order
  }

  // @ts-expect-error the attributes are an object, not a promise of one
  @Traced({ attributes: async () => ({ a: 1 }) })
  asyncAttributes(): void {}

  // @ts-expect-error a method only
  @Traced()
  field = 1
}

// Read back, the options do not say which parameters their callback takes: calling it needs a cast.
const read = reflect.get(Orders, Traced, 'ship')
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
