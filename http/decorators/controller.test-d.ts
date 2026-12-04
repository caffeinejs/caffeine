import { Controller } from '../index.js'

class Store {
  readonly kind = 'store'
}

class Clock {
  readonly kind = 'clock'
}

@Controller('/users')
class _Users {}

// @ts-expect-error A controller path holds no parameter
@Controller('/user/:id')
class _User {}

// A dependency tuple named as the first type argument still types the constructor.
@Controller<[Store]>('/stores', [Store])
class _Stores {
  constructor(readonly store: Store) {}
}

// @ts-expect-error The constructor takes what the tuple names
@Controller<[Store]>('/clocks', [Store])
class _Clocks {
  constructor(readonly clock: Clock) {}
}
