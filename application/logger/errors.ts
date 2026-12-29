import { errMessage } from '@caffeinejs/std/err'

import { ErrCaffeine } from '../error.js'

/** Thrown when a `ConsoleLogger` is set to a level outside the `LOG_LEVELS`. */
export class ErrInvalidLogLevel extends ErrCaffeine {
  constructor(level: string) {
    super(
      errMessage(`Cannot set log level "${level}": level must be one of trace, debug, info, warn, error, fatal, silent`)
        .reference('@caffeinejs/application', ErrInvalidLogLevel)
        .build(),
      'ERR_INVALID_LOG_LEVEL',
    )
  }
}

/** Thrown when a logger is provided and one already was. */
export class ErrLoggerAlreadyConfigured extends ErrCaffeine {
  constructor() {
    super(
      errMessage('Cannot configure logger: a logger has already been provided')
        .solutions(
          'Configure the logger once, through `.logger(l => l.use(...))` or `ApplicationOptions.logger`, not both',
        )
        .reference('@caffeinejs/application', ErrLoggerAlreadyConfigured)
        .build(),
      'ERR_LOGGER_ALREADY_CONFIGURED',
    )
  }
}
