import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { ScopedServer } from '@caffeinejs/http'
import { configurationError, stripBasePath } from '@caffeinejs/http/platform'
import { staticFiles } from '@caffeinejs/static'

import type { ViteOptions } from './builder.js'
import { BUILD_FILE, CLIENT_DIRECTORY, SERVER_DIRECTORY, SERVER_FILE, type FrontEndBuild } from './contract.js'
import type { LoadFrontEnd } from './front_end.js'

/** The front end `vite build` wrote: its files are served from the build, and the module that renders is loaded once. */
export async function builtFrontEnd({ outDir }: ViteOptions, server: ScopedServer): Promise<LoadFrontEnd> {
  const client = join(outDir, CLIENT_DIRECTORY)
  const build = await readBuild(client, outDir)
  const module: unknown = await import(
    /* @vite-ignore */ pathToFileURL(join(outDir, SERVER_DIRECTORY, SERVER_FILE)).href
  )

  // A base on another host, such as a CDN, keeps its path, so the CDN can fetch the files from the application.
  const { pathname } = new URL(build.base, 'http://localhost')
  // The server adds its own base path back.
  const prefix = stripBasePath(pathname, server.basePath) ?? pathname
  // Vite names every file under `assets/` after its content, so a browser may keep it for good.
  server.use(staticFiles(s => s.serve(client, { prefix, anonymous: true, immutable: ['assets/**'] })))

  const loaded = { server: module, scripts: build.scripts, styles: build.styles, preloads: build.preloads }

  return () => Promise.resolve(loaded)
}

async function readBuild(client: string, outDir: string): Promise<FrontEndBuild> {
  try {
    return JSON.parse(await readFile(join(client, BUILD_FILE), 'utf8')) as FrontEndBuild
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err
    }

    throw configurationError(
      `Cannot serve the front end: no build in "${outDir}"`,
      'Run "vite build" before the application starts',
      'Call outDir(...) with the folder vite.config.ts builds into',
      'Set NODE_ENV to "development" to work on the front end with Vite',
    )
  }
}
