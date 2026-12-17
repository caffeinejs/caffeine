import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ErrHTTPServiceUnavailable, type HTTPSetupContext } from '@caffeinejs/http'
import { configurationError } from '@caffeinejs/http/platform'
import type * as Vite from 'vite'

import type { ViteOptions } from './builder.js'
import { FRONT_END_PLUGIN, type FrontEndEntries } from './contract.js'
import type { LoadFrontEnd } from './front_end.js'

/** The front end from the application's own Vite, which starts once the application listens or a page first asks. */
export async function devFrontEnd(options: ViteOptions, context: HTTPSetupContext): Promise<LoadFrontEnd> {
  const { createServer, resolveConfig } = await loadVite(options.root)
  // Checked at start-up without starting Vite: an application that only boots, as a test or a script does, needs none.
  entriesOf(await resolveConfig({ root: options.root }, 'serve'), options)

  let starting: Promise<Vite.ViteDevServer> | undefined

  const start = async (): Promise<Vite.ViteDevServer> => {
    const server = await createServer({ root: options.root })
    try {
      return await server.listen()
    } catch (err) {
      await server.close()
      throw err
    }
  }

  // One start for all that need it. A failed one is forgotten, so the next page tries again: a busy port may be free.
  const running = (): Promise<Vite.ViteDevServer> =>
    (starting ??= start().catch((err: unknown) => {
      starting = undefined
      throw err
    }))

  // After the application: an open page reloads as soon as Vite is back, so the application has to be there first.
  context.server.onListen(async () => {
    const server = await running()
    context.logger.info({ url: server.config.server.origin }, 'Vite serves the front end for development')
  })

  context.server.onClose(async () => {
    const server = await starting?.catch(() => undefined)
    await server?.close()
  })

  return async () => {
    // `app.request()` may come before the server listens, or without it ever listening.
    const server = await running()
    // A restart stops listening first and forgets the URLs last, once the old server has closed.
    if (!server.httpServer?.listening || server.resolvedUrls === null) {
      throw new ErrHTTPServiceUnavailable('Vite is restarting: reload the page')
    }

    const entries = entriesOf(server.config, options)
    const at = server.config.server.origin! + server.config.base

    return {
      server: await server.ssrLoadModule(`/${entries.server}`),
      scripts: [`${at}@vite/client`, `${at}${entries.client}`],
      styles: entries.styles.map(style => at + style),
      preloads: [],
    }
  }
}

/** The application's own Vite, so development and `vite build` run the same one. */
async function loadVite(root: string): Promise<typeof Vite> {
  let resolved: string
  try {
    resolved = createRequire(join(root, 'package.json')).resolve('vite')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
      throw err
    }

    throw configurationError(
      `Cannot serve the front end for development: Vite is not installed in "${root}"`,
      'Set NODE_ENV to "production" to serve the build',
      'Install vite as a development dependency',
    )
  }

  return (await import(/* @vite-ignore */ pathToFileURL(resolved).href)) as typeof Vite
}

/** What `caffeine()` was given. Read again on each load: Vite rebuilds its config when `vite.config.ts` changes. */
function entriesOf(config: Vite.ResolvedConfig, options: ViteOptions): FrontEndEntries {
  const entries = config.plugins.find(plugin => plugin.name === FRONT_END_PLUGIN)?.api as FrontEndEntries | undefined
  if (entries === undefined) {
    throw configurationError(
      `Cannot serve the front end: no caffeine() plugin in the Vite config of "${options.root}"`,
      'Add caffeine({ client, server }) from @caffeinejs/vite/plugin to the plugins of vite.config.ts',
      'Call root(...) with the directory that holds vite.config.ts',
    )
  }
  if (entries.outDir !== options.outDir) {
    throw configurationError(
      `Cannot serve the front end: vite.config.ts builds into "${entries.outDir}" and the application reads "${options.outDir}"`,
      'Give outDir(...) the folder of build.outDir in vite.config.ts',
    )
  }

  return entries
}
