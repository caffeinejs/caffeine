import { ErrCaffeine } from '../error.js'

/**
 * Thrown when the drain delay does not fit in the termination grace period, or a duration is longer than a timer can
 * wait.
 */
export class ErrShutdownConfiguration extends ErrCaffeine {
  constructor(message: string) {
    super(message, 'ERR_SHUTDOWN_CONFIGURATION')
  }
}
