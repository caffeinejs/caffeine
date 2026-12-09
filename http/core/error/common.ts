import { errMessage } from '@caffeinejs/std/err'

export class ErrCaffeineWebApplication extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = 'ErrCaffeineWebApplication'
    this.code = code
  }
}

export class ErrConfiguration extends ErrCaffeineWebApplication {
  constructor(message: string) {
    super(message, 'ERR_CONFIGURATION')
    this.name = 'ErrConfiguration'
  }
}

/**
 * Thrown when a plugin or a hook is added to a server after that server was built.
 *
 * What a server runs is composed into its routes at start-up, so a later addition would silently never run.
 * Refusing it is the only way the caller finds out.
 */
export class ErrPipelineSealed extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage(
        'Cannot add a plugin or a hook: the server is already built, and what it runs was composed at start-up',
      )
        .reference('@caffeinejs/http', ErrPipelineSealed)
        .build(),
      'ERR_PIPELINE_SEALED',
    )
    this.name = 'ErrPipelineSealed'
  }
}
