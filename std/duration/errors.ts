import { errMessage } from '../err/index.js'

/** Thrown when a value is not a valid duration. */
export class ErrInvalidDuration extends Error {
  readonly code = 'ERR_INVALID_DURATION'

  constructor(value: number | string, reason: string) {
    super(
      errMessage(`Cannot parse duration "${value}": ${reason}`)
        .reference('@caffeinejs/std', ErrInvalidDuration)
        .build(),
    )
    this.name = 'ErrInvalidDuration'
  }
}
