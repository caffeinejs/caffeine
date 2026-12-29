import { errMessage } from '../err/index.js'

/** Thrown when a value is not a valid byte size. */
export class ErrInvalidByteSize extends Error {
  readonly code = 'ERR_INVALID_BYTE_SIZE'

  constructor(value: number | string, reason: string) {
    super(
      errMessage(`Cannot parse byte size "${value}": ${reason}`)
        .reference('@caffeinejs/std', ErrInvalidByteSize)
        .build(),
    )
    this.name = 'ErrInvalidByteSize'
  }
}
