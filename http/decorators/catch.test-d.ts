import { Catch } from '../index.js'

class Store {
  readonly kind = 'store'
}

class Clock {
  readonly kind = 'clock'
}

@Catch(Error)
class _Bare {}

@Catch([TypeError, RangeError])
class _Several {}

@Catch(Error, [Store])
class _WithDependency {
  constructor(readonly store: Store) {}
}

// @ts-expect-error The constructor takes a parameter that no dependency fills
@Catch(Error)
class _Forgotten {
  constructor(readonly store: Store) {}
}

// @ts-expect-error The dependency is not of the parameter's type
@Catch(Error, [Clock])
class _Mismatched {
  constructor(readonly store: Store) {}
}

// A method's dependencies are its controller's, whatever the controller's constructor takes.
class _Methods {
  constructor(readonly store: Store) {}

  @Catch(Error)
  onError(): void {}

  // @ts-expect-error Dependencies apply to a handler class only
  @Catch(Error, [Store])
  onErrorWithDependency(): void {}
}
