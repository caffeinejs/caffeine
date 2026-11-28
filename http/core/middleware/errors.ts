import { errMessage } from '@caffeinejs/std/err'

import { ErrCaffeineWebApplication } from '../error/common.js'

/**
 * ErrPipelineSealed is thrown when a middleware, a plugin or a hook is added to a server after that server was built.
 *
 * What a server runs is composed into its routes at start-up, so a later addition would silently never run.
 * Refusing it is the only way the caller finds out.
 */
export class ErrPipelineSealed extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage(
        'Cannot add a middleware, a plugin or a hook: the server is already built, and what it runs was composed at ' +
          'start-up',
      )
        .reference('@caffeinejs/http', ErrPipelineSealed)
        .build(),
      'ERR_PIPELINE_SEALED',
    )
    this.name = 'ErrPipelineSealed'
  }
}

/**
 * ErrNextCalledTwice is thrown when one middleware calls `next()` more than once.
 *
 * The second call would run the rest of the pipeline — and the handler — a second time, against a request
 * that is often already answered. Treated as the programming error it is rather than deduplicated, because
 * a middleware that does this has lost track of its own control flow.
 */
export class ErrNextCalledTwice extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage('Cannot continue the pipeline: next() was called more than once by the same middleware')
        .reference('@caffeinejs/http', ErrNextCalledTwice)
        .build(),
      'ERR_NEXT_CALLED_TWICE',
    )
    this.name = 'ErrNextCalledTwice'
  }
}
