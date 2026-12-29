import { errMessage } from '@caffeinejs/std/err'

/**
 * Thrown by `buildStatic()`, and at start-up by a `mode: 'scan'` mount, when the root cannot be read or a file has no
 * content type or a name the router would read as syntax.
 */
export class ErrStaticBuild extends Error {
  readonly code = 'ERR_STATIC_BUILD'

  constructor(root: string, detail: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot build static files from "${root}": ${detail}`)
        .solutions(...solutions)
        .reference('@caffeinejs/static', ErrStaticBuild)
        .build(),
    )
    this.name = 'ErrStaticBuild'
  }
}
