import { reflect } from '@caffeinejs/di'
import type { Attributes } from '@opentelemetry/api'
import { expectTypeOf } from 'vitest'

import { Counted, type CountedOptions } from './counted.js'

interface Order {
  readonly channel: string
  readonly items: readonly string[]
}

// Every class here only exists for the compiler: the file is type-checked, never run.
class Orders {
  @Counted({ name: 'shop.orders' })
  place(order: Order): void {
    void order
  }

  // The callbacks take the method's own parameters, or fewer of them.
  @Counted({
    name: 'shop.items',
    attributes: (order, express) => {
      expectTypeOf(order).toEqualTypeOf<Order>()
      expectTypeOf(express).toEqualTypeOf<boolean | undefined>()
      return { 'shop.order.channel': order.channel }
    },
    value: order => order.items.length,
  })
  async ship(order: Order, express?: boolean): Promise<void> {
    void [order, express]
  }

  @Counted({ name: 'shop.orders', attributes: { 'shop.order.channel': 'web' } })
  echo<T>(value: T): T {
    return value
  }
}

// A decorator kept in a constant goes on any method whose parameters its callbacks can take.
const counted = Counted({ name: 'shop.orders' })
const countedOnce = Counted({
  name: 'shop.orders',
  attributes: () => ({ 'shop.order.channel': 'web' }),
  value: () => 1,
})
const countedItems = Counted({ name: 'shop.items', value: (order: Order) => order.items.length })
const countedBoth = Counted({
  name: 'shop.items',
  attributes: (id: string) => ({ id }),
  value: (id: string, units: number) => units + id.length,
})
const countedRest = Counted({ name: 'shop.items', value: (...ids: string[]) => ids.length })
const countedText = Counted({ name: 'shop.items', value: (id: string) => id.length })
const countedMany = Counted({ name: 'shop.items', value: (id: string, ...more: string[]) => id.length + more.length })
const countedOrders = Counted({ name: 'shop.items', value: (...orders: Order[]) => orders.length })
const countedLists = Counted({ name: 'shop.items', value: (...args: [string] | [string, number]) => args.length })
const countedNever = Counted({
  name: 'shop.items',
  attributes: (kind: 'a') => ({ kind }),
  value: (kind: 'b') => kind.length,
})
const typed: CountedOptions<[id: string]> = { name: 'shop.orders', attributes: id => ({ id }) }
const countedByID = Counted(typed)

class Reused {
  @counted
  none(): void {}

  @counted
  async one(order: Order): Promise<void> {
    void order
  }

  @countedOnce
  two(id: string, express?: boolean): string {
    void express
    return id
  }

  @countedItems
  same(order: Order): void {
    void order
  }

  @countedItems
  more(order: Order, express: boolean): void {
    void [order, express]
  }

  @countedByID
  byID(id: string): void {
    void id
  }

  @Counted(typed)
  inPlace(id: string, express: boolean): void {
    void [id, express]
  }

  @countedBoth
  both(id: string, units: number): void {
    void [id, units]
  }

  @countedRest
  rest(...ids: string[]): void {
    void ids
  }

  @countedText
  text(id: string, units?: number): void {
    void [id, units]
  }

  // @ts-expect-error `value` takes two parameters, and the method has one
  @countedBoth
  half(id: string): void {
    void id
  }

  // @ts-expect-error every argument is text to the callback
  @countedRest
  restOfNumbers(id: number): void {
    void id
  }

  // @ts-expect-error the arguments after the first are text to the callback too
  @countedMany
  many(id: string, units: number): void {
    void [id, units]
  }

  // @ts-expect-error the second argument is a number to the callback, when there is one
  @countedLists
  lists(id: string, express: boolean): void {
    void [id, express]
  }

  @countedLists
  list(id: string, units: number): void {
    void [id, units]
  }

  // @ts-expect-error one method cannot satisfy both callbacks
  @countedNever
  never(units: number): void {
    void units
  }

  // @ts-expect-error one of the argument lists holds a number
  @countedText
  either(...args: [string] | [number]): void {
    void args
  }

  // @ts-expect-error the argument may be missing
  @countedText
  optional(id?: string): void {
    void id
  }

  // @ts-expect-error the callback takes an order, not a string
  @countedItems
  other(id: string): void {
    void id
  }

  // @ts-expect-error the callback takes an order, and the method has none
  @countedItems
  fewer(): void {}
}

// A parameter typed by the class is known by its constraint only.
class Repository<T extends Order> {
  @countedItems
  save(order: T): void {
    void order
  }

  @countedItems
  saveAs(order: T, name?: string): void {
    void [order, name]
  }

  @countedItems
  echo<O extends Order>(order: O): O {
    return order
  }

  @countedItems
  tagged(order: T, ...tags: string[]): void {
    void [order, tags]
  }

  @countedOrders
  all(...orders: T[]): void {
    void orders
  }

  @countedItems
  map<Z>(order: T, to: (order: T) => Z): Z {
    return to(order)
  }

  @countedItems
  read<K extends keyof T>(order: T, key: K): T[K] {
    return order[key]
  }

  @countedItems
  same<O extends T>(order: O): O {
    return order
  }

  // @ts-expect-error one method cannot satisfy both callbacks
  @countedNever
  kind(kind: T): void {
    void kind
  }

  // @ts-expect-error the callback takes an order, which the constraint does not promise
  @countedText
  text(order: T): void {
    void order
  }

  // @ts-expect-error the argument may be missing
  @countedItems
  optional(order?: T): void {
    void order
  }
}

class Refused {
  // @ts-expect-error the options are required
  @Counted()
  noOptions(): void {}

  // @ts-expect-error the name is required
  @Counted({})
  noName(): void {}

  // @ts-expect-error only the documented options exist
  @Counted({ name: 'shop.orders', tags: {} })
  unknownOption(): void {}

  // @ts-expect-error the callback takes the method's parameters
  @Counted({ name: 'shop.orders', attributes: (id: number) => ({ id }) })
  wrongParameter(order: Order): void {
    void order
  }

  // @ts-expect-error every argument is text to the callback
  @Counted({ name: 'shop.items', value: (...ids: string[]) => ids.length })
  wrongRest(id: number): void {
    void id
  }

  // @ts-expect-error the value is a number, not a promise of one
  @Counted({ name: 'shop.orders', value: async () => 1 })
  asyncValue(): void {}

  // @ts-expect-error the attributes are an object, not a promise of one
  @Counted({ name: 'shop.orders', attributes: async () => ({ a: 1 }) })
  asyncAttributes(): void {}

  // @ts-expect-error a method only
  @Counted({ name: 'shop.orders' })
  field = 1
}

// Read back, the options do not say which parameters their callbacks take: calling one needs a cast.
const read = reflect.get(Orders, Counted, 'ship')
expectTypeOf(read?.name).toEqualTypeOf<string | undefined>()
if (typeof read?.attributes === 'function') {
  // @ts-expect-error the callback takes an order
  read.attributes(42)
  // @ts-expect-error the callback takes an order
  const bare: () => Attributes = read.attributes
  void [bare, read.attributes as (order: Order, units: number) => Attributes]
}
// @ts-expect-error the callback takes an order
read?.value?.(42)
if (read?.value !== undefined) {
  // @ts-expect-error the callback takes an order
  const bare: () => number = read.value
  void [
    bare,
    read.value as () => number,
    read.value as (order: Order, units: number) => number,
    read.value as (...orders: Order[]) => number,
  ]
}

void [Orders, Reused, Repository, Refused]
