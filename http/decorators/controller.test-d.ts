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

@Controller('/inferred', [Store])
class _Inferred {
  constructor(readonly store: Store) {}
}

// An optional parameter needs no dependency.
@Controller('/optional')
class _Optional {
  constructor(readonly limit?: number) {}
}

// @ts-expect-error The constructor takes a parameter that no dependency fills
@Controller('/forgotten')
class _Forgotten {
  constructor(readonly store: Store) {}
}

// @ts-expect-error Naming the dependency tuple does not replace the list
@Controller<[Store]>('/named')
class _NamedForgotten {
  constructor(readonly store: Store) {}
}

// @ts-expect-error One dependency for a two-parameter constructor
@Controller('/short', [Store])
class _Short {
  constructor(
    readonly store: Store,
    readonly clock: Clock,
  ) {}
}
