import { type Duration, formatDuration, MAX_TIMER_DELAY } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

export class ErrBFF extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = new.target.name
    this.code = code
  }
}

/** The call outlived the deadline {@link timeout} was given. */
export class ErrBFFTimeout extends ErrBFF {
  readonly timeout: Duration

  constructor(timeout: Duration) {
    super(
      errMessage(`The call exceeded ${timeout}ms`).reference('@caffeinejs/http', ErrBFFTimeout).build(),
      'ERR_BFF_TIMEOUT',
    )
    this.timeout = timeout
  }
}

/** `timeout` was given a duration that is not finite, not above zero, or longer than {@link MAX_TIMER_DELAY}. */
export class ErrBFFInvalidTimeout extends ErrBFF {
  constructor(limit: Duration) {
    super(
      errMessage(
        `Cannot set a timeout of ${formatDuration(limit)}: a timeout must be a positive duration of at most ${formatDuration(MAX_TIMER_DELAY)}`,
      )
        .reference('@caffeinejs/http', ErrBFFInvalidTimeout)
        .build(),
      'ERR_BFF_INVALID_TIMEOUT',
    )
  }
}
