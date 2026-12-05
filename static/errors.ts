import { ErrCaffeineWebApplication } from '@caffeinejs/http'
import { errMessage, type ErrMessageBuilder } from '@caffeinejs/std/err'

/**
 * ErrStaticScanInProduction is thrown at start-up by a `mode: 'scan'` mount where `NODE_ENV` is `production` and
 * `allowProduction()` was not called.
 */
export class ErrStaticScanInProduction extends ErrCaffeineWebApplication {
  constructor(root: string) {
    super(
      errMessage(`Cannot serve "${root}" in scan mode in production`)
        .solutions(
          "Run buildStatic({ root }) from @caffeinejs/static/build in the build and remove mode: 'scan'",
          'Call allowProduction() on the builder',
        )
        .reference('@caffeinejs/static', ErrStaticScanInProduction)
        .build(),
      'ERR_STATIC_SCAN_IN_PRODUCTION',
    )
    this.name = 'ErrStaticScanInProduction'
  }
}

/**
 * ErrStaticRouteConflict is thrown at start-up when two files of one `staticFiles(...)` registration answer one URL:
 * two mounts listing one path, an index directory equal to another file's URL, a file at another file's fingerprinted
 * URL, or a nested mount whose directory route takes in another's files, or a mount's fallback at another's directory
 * route or taking in its files. Without `second`, another route of the registration answers the file's URL, as the
 * router matches it.
 */
export class ErrStaticRouteConflict extends ErrCaffeineWebApplication {
  /**
   * @param fallback - Whether one of the two is a mount's fallback, which unrouted does not take off the router
   */
  constructor(url: string, first: string, second?: string, fallback = false) {
    const message =
      second === undefined
        ? errMessage(`Cannot register "${url}": "${first}" answers another route at that URL`).solutions(
            'Move the other route to a path no file has',
            'Serve the directory under its own prefix',
            'Add the file to unrouted on its mount',
          )
        : errMessage(`Cannot register "${url}": "${first}" and "${second}" both answer it`).solutions(
            'Serve one of the directories under its own prefix',
            fallback ? 'Remove fallback from the mount that sets it' : 'Add one of the files to unrouted on its mount',
          )

    super(message.reference('@caffeinejs/static', ErrStaticRouteConflict).build(), 'ERR_STATIC_ROUTE_CONFLICT')
    this.name = 'ErrStaticRouteConflict'
  }
}

/**
 * Why a static helper could not answer: the request matched no route (`'unmatched'`), no `staticFiles(...)` is
 * installed (`'uninstalled'`) or it serves no root (`'empty'`), no mount serves the root given (`'root'`), the mount
 * lists no such file (`'unlisted'`), `unrouted` keeps the file off the router (`'unrouted'`), or the mount is in live
 * mode (`'live'`).
 */
export type StaticFileMiss = 'unmatched' | 'uninstalled' | 'empty' | 'root' | 'unlisted' | 'unrouted' | 'live'

/**
 * ErrStaticFileUnavailable is thrown by `sendFile`, `assetURL` and `assetIntegrity` when no mount can answer the call:
 * see {@link StaticFileMiss}.
 */
export class ErrStaticFileUnavailable extends ErrCaffeineWebApplication {
  /**
   * @param path - The path the helper was given, named by `assetURL` and `assetIntegrity`
   * @param root - The mount's root, read by `'root'`, `'unlisted'`, `'unrouted'` and `'live'`
   */
  constructor(
    helper: 'sendFile' | 'assetURL' | 'assetIntegrity',
    reason: StaticFileMiss,
    path?: string,
    root?: string,
  ) {
    const call =
      helper === 'sendFile'
        ? 'send a file'
        : helper === 'assetURL'
          ? `build the URL of "${path}"`
          : `read the integrity of "${path}"`
    let message: ErrMessageBuilder

    switch (reason) {
      case 'unmatched':
        message = errMessage(`Cannot ${call}: the request matched no route, so no mount can be found`).solutions(
          `Answer the request from a route, such as a "/*" route that calls ${helper}`,
        )
        break
      case 'uninstalled':
        message = errMessage(`Cannot ${call}: staticFiles(...) is not installed`).solutions(
          'Install staticFiles(s => s.serve(root)) on the server that serves this route',
        )
        break
      case 'empty':
        message = errMessage(`Cannot ${call}: staticFiles(...) serves no root`).solutions(
          'Add .serve(root) to staticFiles(...)',
        )
        break
      case 'root':
        message = errMessage(`Cannot ${call} from "${root}": no mount serves it`).solutions(
          'Pass a root a .serve(...) call serves',
          `Add .serve("${root}") to staticFiles(...)`,
        )
        break
      case 'unlisted':
        message = errMessage(`Cannot ${call}: the mount of "${root}" lists no such file`).solutions(
          'Pass the manifest key of a file the mount lists, such as "assets/app.js"',
          'Run buildStatic({ root }) from @caffeinejs/static/build after the front-end build',
        )
        break
      case 'unrouted':
        message = errMessage(
          `Cannot ${call}: unrouted keeps the file off the router of "${root}", so no URL answers it`,
        ).solutions('Remove the file from unrouted on its mount', 'Send it with sendFile from a route of your own')
        break
      case 'live':
        message = errMessage(
          `Cannot ${call}: the mount of "${root}" is in live mode, which serves files from its routes only`,
        ).solutions(
          "Serve the directory with mode 'manifest' or 'scan'",
          "Link to the file's URL under the mount's prefix",
        )
        break
    }

    super(message.reference('@caffeinejs/static', ErrStaticFileUnavailable).build(), 'ERR_STATIC_FILE_UNAVAILABLE')
    this.name = 'ErrStaticFileUnavailable'
  }
}

/**
 * ErrStaticFileUnreadable is thrown by a live mount's route when a file it checked cannot be opened, for a reason
 * other than its absence: a permission, the open file limit, an I/O error. `cause` holds the file system's error.
 * The application's error handler answers it, a 500 by default.
 */
export class ErrStaticFileUnreadable extends ErrCaffeineWebApplication {
  /** @param path - The path on disk of the file */
  constructor(path: string, cause: NodeJS.ErrnoException) {
    const message = errMessage(`Cannot serve "${path}": opening it failed with ${cause.code}`)

    if (cause.code === 'EACCES' || cause.code === 'EPERM') {
      message.solutions('Give the server process read access to the file')
    } else if (cause.code === 'EMFILE') {
      message.solutions('Raise the open file limit of the server process')
    } else if (cause.code === 'ENFILE') {
      message.solutions('Raise the system-wide open file limit')
    }

    super(message.reference('@caffeinejs/static', ErrStaticFileUnreadable).build(), 'ERR_STATIC_FILE_UNREADABLE')
    this.name = 'ErrStaticFileUnreadable'
    this.cause = cause
  }
}
