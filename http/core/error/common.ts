import { formatDuration, type Duration } from '@caffeinejs/std/duration'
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

/** Thrown when a plugin or a hook is added to a server after that server was built. */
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

/** Thrown when a plugin or an `onReady` hook is still running once `pluginTimeout` has passed. */
export class ErrPluginTimeout extends ErrCaffeineWebApplication {
  /** @param what - What was still running, as it reads in a sentence, e.g. `plugin "audit"`. */
  constructor(what: string, limit: Duration) {
    super(
      errMessage(`Cannot start the server: ${what} did not finish within ${formatDuration(limit)}`)
        .solutions(
          'Give what it waits for, such as a connection, a timeout of its own that fails with the reason',
          'Raise the limit with ".server(() => ({ pluginTimeout: 30 * Second }))", or set it to 0 for no limit',
        )
        .reference('@caffeinejs/http', ErrPluginTimeout)
        .build(),
      'ERR_PLUGIN_TIMEOUT',
    )
    this.name = 'ErrPluginTimeout'
  }
}
