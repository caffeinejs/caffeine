import { existsSync, realpathSync } from 'node:fs'
import { posix, relative, resolve, sep } from 'node:path'

import { configurationError } from '@caffeinejs/http/platform'
import type { Manifest, Plugin, ResolvedConfig } from 'vite'

import {
  BUILD_FILE,
  CLIENT_DIRECTORY,
  FRONT_END_PLUGIN,
  SERVER_DIRECTORY,
  SERVER_FILE,
  type FrontEndEntries,
} from '../contract.js'
import { recordOf } from './record.js'
import { caffeineStatic } from './static.js'

export interface CaffeineOptions {
  /** The script the browser runs, from Vite's root, such as `'web/entry-client.tsx'`. */
  readonly client: string
  /** The module that renders a page on the server: what `frontEnd(ctx)` hands over as `server`. */
  readonly server: string
  /**
   * Stylesheets every page links. One a component imports needs no place here, but development applies it only once
   * the scripts have run. Default `[]`.
   */
  readonly styles?: readonly string[]
}

/**
 * Builds the front end `vite()` serves: `vite build` writes the browser's files, compressed variants included, and the
 * code that renders on the server.
 */
export function caffeine({ client, server, styles = [] }: CaffeineOptions): Plugin[] {
  const entries = {
    // Normalized: in development each one ends a URL, which `./web/x.tsx` cannot.
    client: posix.normalize(client),
    server: posix.normalize(server),
    styles: styles.map(style => posix.normalize(style)),
    // Set in `config`, the first to know Vite's root.
    outDir: '',
  } satisfies FrontEndEntries

  const frontEnd: Plugin = {
    name: FRONT_END_PLUGIN,
    api: entries,
    config(user) {
      const { base } = user
      if (base !== undefined && (base === '' || base.startsWith('.'))) {
        throw configurationError(
          `Cannot build the front end with the relative base "${base}": a page at another path would not find its files`,
          'Set base to a path that starts with "/", or to a URL',
        )
      }
      const root = resolve(user.root ?? '.')
      const out = user.build?.outDir ?? 'dist'
      entries.outDir = resolve(root, out)

      return {
        appType: 'custom',
        // `vite build` then builds both environments, with no flag to remember.
        builder: {},
        // Off as a default: development would not serve these files where the build does.
        publicDir: user.publicDir ?? false,
        environments: {
          client: {
            build: {
              outDir: posix.join(out, CLIENT_DIRECTORY),
              manifest: true,
              // Off, Vite refuses a stylesheet entry and puts a component's CSS where no page links it.
              cssCodeSplit: true,
              // Absolute: Rolldown reads a relative input from the working directory, not from Vite's root.
              rolldownOptions: { input: [client, ...styles].map(entry => resolve(root, entry)) },
            },
          },
          ssr: {
            build: {
              outDir: posix.join(out, SERVER_DIRECTORY),
              rolldownOptions: { input: { entry: resolve(root, server) }, output: { entryFileNames: SERVER_FILE } },
            },
          },
        },
      }
    },
    configureServer(server) {
      // The page comes from the application's port, so the URL of an imported image has to name Vite's. Vite calls this
      // again on each restart, which makes a new config and may take another port.
      server.httpServer?.once('listening', () => {
        const { local, network } = server.resolvedUrls!
        server.config.server.origin ??= new URL((local[0] ?? network[0])!).origin
      })
    },
    applyToEnvironment: environment => environment.name === 'client',
    generateBundle: {
      // After Vite's manifest plugin, so the manifest is in the bundle.
      order: 'post',
      handler(_options, bundle) {
        const asset = bundle['.vite/manifest.json']
        if (asset?.type !== 'asset') {
          return
        }
        const source = typeof asset.source === 'string' ? asset.source : new TextDecoder().decode(asset.source)
        const manifest = JSON.parse(source) as Manifest
        const { config } = this.environment
        const keys = {
          client: manifestKey(manifest, entries.client, config),
          styles: entries.styles.map(style => manifestKey(manifest, style, config)),
        }
        this.emitFile({
          type: 'asset',
          fileName: BUILD_FILE,
          source: JSON.stringify(recordOf(manifest, keys, config.base)),
        })
      },
    },
  }

  return [frontEnd, caffeineStatic()]
}

/** The manifest's name for `entry`: Vite lists a linked file under the one it links to, unless it preserves symlinks. */
function manifestKey(
  manifest: Manifest,
  entry: string,
  { root, resolve: { preserveSymlinks } }: Pick<ResolvedConfig, 'root' | 'resolve'>,
): string {
  const file = resolve(root, entry)
  const read = preserveSymlinks || !existsSync(file) ? file : realpathSync(file)
  const key = relative(root, read).split(sep).join(posix.sep)
  if (manifest[key] === undefined) {
    throw configurationError(
      `Cannot build the front end: Vite built nothing under the name "${entry}"`,
      'Name the file in caffeine(...) as it is on disk, from the root of Vite and with its extension',
    )
  }

  return key
}
