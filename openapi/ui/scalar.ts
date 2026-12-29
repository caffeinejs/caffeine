import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { errMessage } from '@caffeinejs/std/err'

import { ErrOpenAPIConfiguration } from '../errors.js'

/** Where the standalone browser build can sit, relative to the directory of the package's main entry. */
const BUNDLE_CANDIDATES = ['browser/standalone.js', '../dist/browser/standalone.js', 'standalone.js']

/**
 * Reads Scalar's standalone browser bundle from the installed `@scalar/api-reference`.
 *
 * @throws ErrOpenAPIConfiguration when the peer dependency is not installed or its layout has moved.
 */
export function readScalarBundle(): string {
  const require = createRequire(import.meta.url)

  let entryDir: string
  try {
    // The package exports no path to the bundle, so it is found from the main entry.
    entryDir = dirname(require.resolve('@scalar/api-reference'))
  } catch {
    throw notInstalled('"@scalar/api-reference" is not installed')
  }

  for (const candidate of BUNDLE_CANDIDATES) {
    try {
      return readFileSync(join(entryDir, candidate), 'utf8')
    } catch {
      continue
    }
  }

  throw notInstalled(
    `the standalone browser bundle was not found under "${entryDir}" — the package layout may have changed`,
  )
}

function notInstalled(reason: string): ErrOpenAPIConfiguration {
  return new ErrOpenAPIConfiguration(
    errMessage(`Cannot serve the OpenAPI documentation UI: ${reason}`)
      .solutions(
        'Install it with "npm install --save-dev @scalar/api-reference"',
        'Call .docs(false) on the OpenAPI builder to serve the document without a UI',
      )
      .reference('@caffeinejs/openapi', ErrOpenAPIConfiguration)
      .build(),
  )
}

/**
 * What the page hands Scalar first: an empty `proxyUrl`, so that no "Try it" request goes through a third-party host.
 */
const DEFAULT_CONFIGURATION: Record<string, unknown> = { proxyUrl: '' }

/** The HTML page that shows the document at `specURL` with Scalar. */
export function scalarPage(options: {
  title: string
  specURL: string
  assetURL: string
  configuration?: Record<string, unknown>
}): string {
  const configuration = JSON.stringify({ ...DEFAULT_CONFIGURATION, ...options.configuration })

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHTML(options.title)}</title>
  </head>
  <body>
    <div id="app"></div>
    <script id="api-reference" data-url="${escapeHTML(options.specURL)}" data-configuration="${escapeHTML(configuration)}"></script>
    <script src="${escapeHTML(options.assetURL)}"></script>
  </body>
</html>
`
}

function escapeHTML(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
