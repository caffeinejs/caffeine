import { errMessage } from '@caffeinejs/std/err'

import { ErrCaffeineWebApplication } from '../error/common.js'
import { ErrHTTPBadRequest, ErrHTTPContentTooLarge } from '../error/http.js'

/** The limit a multipart body passed: one of `multipart()`'s settings, or the fixed cap on one part's headers. */
export type MultipartLimit = 'maxFileSize' | 'maxFieldSize' | 'maxFiles' | 'maxFields' | 'partHeaders'

/** A multipart body that does not parse: a 400 with the code `ERR_MULTIPART_MALFORMED`. */
export class ErrMultipartMalformed extends ErrHTTPBadRequest {
  constructor(reason: string) {
    super(`Cannot read the multipart body: ${reason}`, { code: 'ERR_MULTIPART_MALFORMED' })
    this.name = 'ErrMultipartMalformed'
  }
}

/**
 * A multipart body over one of its limits: a 413 with the code `ERR_MULTIPART_LIMIT`. `limit` says which, so an error
 * handler can tell a file that is too large from too many files. The message never carries a name from the body.
 */
export class ErrMultipartLimit extends ErrHTTPContentTooLarge {
  readonly limit: MultipartLimit

  constructor(limit: MultipartLimit, message: string) {
    super(message, { code: 'ERR_MULTIPART_LIMIT' })
    this.name = 'ErrMultipartLimit'
    this.limit = limit
  }
}

/** `multipartBody(ctx)` on a route `multipart()` does not cover. Answers 500. */
export class ErrMultipartNotEnabled extends ErrCaffeineWebApplication {
  /**
   * @param route - The route, e.g. `POST /uploads`.
   */
  constructor(route: string) {
    super(
      errMessage(`Cannot read the multipart body of "${route}": multipart() does not cover the route`)
        .solutions(
          'Register it where it covers the route: .use(multipart())',
          'Declare the upload in the body schema with $t.File(), or remove the body schema: a route that validates a parsed body takes no multipart body',
          'Remove @Body(...) or .body(...) from the route: multipart() leaves such a route to it',
        )
        .reference('@caffeinejs/http', ErrMultipartNotEnabled)
        .build(),
      'ERR_MULTIPART_NOT_ENABLED',
    )
    this.name = 'ErrMultipartNotEnabled'
  }
}

/** A file's stream read after the next part was asked for: its bytes were dropped to reach that part. */
export class ErrMultipartPartSkipped extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage('Cannot read the file: the next part was asked for before the file was read')
        .solutions(
          "Read or cancel a file's stream before asking for the next part",
          'Buffer the files with formData(), file() or files()',
        )
        .reference('@caffeinejs/http', ErrMultipartPartSkipped)
        .build(),
      'ERR_MULTIPART_PART_SKIPPED',
    )
    this.name = 'ErrMultipartPartSkipped'
  }
}

/**
 * `stream()` or `streams()` on a multipart body `formData()` was called on, which reads it whole: its files can no
 * longer be streamed. Answers 500.
 */
export class ErrMultipartBodyBuffered extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage('Cannot stream the files: formData() reads the multipart body whole')
        .solutions(
          'Remove the formData(), file() or files() call that runs before the handler, such as one in an onBeforeHandler hook',
          'Read the files with formData(), file() or files() instead of stream() or streams()',
        )
        .reference('@caffeinejs/http', ErrMultipartBodyBuffered)
        .build(),
      'ERR_MULTIPART_BODY_BUFFERED',
    )
    this.name = 'ErrMultipartBodyBuffered'
  }
}
