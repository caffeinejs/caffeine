import { ErrCaffeineWebApplication } from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'

/** Thrown at start-up in production when `allowProduction()` was not called. */
export class ErrDevToolsInProduction extends ErrCaffeineWebApplication {
  constructor(...solutions: string[]) {
    super(
      errMessage('Cannot install devtools: NODE_ENV is "production"')
        .solutions(
          ...solutions,
          'Call "allowProduction()" on the devtools builder, and protect the endpoints with "authorize(...)"',
          'Leave devtools out of production builds',
        )
        .reference('@caffeinejs/devtools', ErrDevToolsInProduction)
        .build(),
      'ERR_DEVTOOLS_IN_PRODUCTION',
    )
    this.name = 'ErrDevToolsInProduction'
  }
}

/** Thrown at start-up when a devtools option is malformed. */
export class ErrDevToolsConfiguration extends ErrCaffeineWebApplication {
  constructor(message: string) {
    super(message, 'ERR_DEVTOOLS_CONFIGURATION')
    this.name = 'ErrDevToolsConfiguration'
  }
}
