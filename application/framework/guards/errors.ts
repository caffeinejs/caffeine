import { ErrCaffeine } from '../../error.js'

/** Thrown when a guard key has no binding, or what is bound to it has no `guard` method. */
export class ErrGuardConfiguration extends ErrCaffeine {
  constructor(message: string) {
    super(message, 'ERR_GUARD_CONFIGURATION')
  }
}
