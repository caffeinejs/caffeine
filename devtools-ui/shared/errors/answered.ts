import { ErrCaffeineWebApplication } from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'

/** Thrown when the devtools answer a resource with anything but `200`. */
export class ErrDevToolsAnswered extends ErrCaffeineWebApplication {
  constructor(
    readonly status: number,
    readonly statusText: string,
  ) {
    super(
      errMessage(`Cannot read the devtools: they answered ${status} ${statusText}`)
        .reference('@caffeinejs/devtools-ui', ErrDevToolsAnswered)
        .build(),
      'ERR_DEVTOOLS_ANSWERED',
    )
    this.name = 'ErrDevToolsAnswered'
  }
}
