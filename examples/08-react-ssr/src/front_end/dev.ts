import { fileURLToPath } from 'node:url'

import { createServer } from 'vite'

import type * as ServerEntry from '../../web/shell/entry-server.js'
import type { FrontEnd } from './front_end.js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/**
 * The front end as it is edited: Vite serves the browser's modules on its own port, and compiles the server's on demand.
 *
 * Vite listens once the application does. An open page reloads as soon as Vite is back from a restart, so the
 * application has to be there first.
 */
export async function devFrontEnd(): Promise<FrontEnd> {
  const vite = await createServer({ root: ROOT })
  const origin = Promise.withResolvers<string>()

  return {
    load: async () => {
      const url = await origin.promise
      const entry = (await vite.ssrLoadModule('/web/shell/entry-server.tsx')) as typeof ServerEntry

      return {
        entry,
        scripts: [`${url}@vite/client`, `${url}web/shell/entry-client.tsx`],
        stylesheets: [`${url}web/styles.css`],
      }
    },
    start: async () => {
      await vite.listen()
      const url = vite.resolvedUrls!.local[0]!
      // The page comes from another port, so the URL of an imported image has to name Vite's.
      vite.config.server.origin = new URL(url).origin
      origin.resolve(url)
    },
    plugin: ({ server }) => {
      // Covers Ctrl+C and `app.close()`. On a SIGTERM, Vite also closes itself and ends the process.
      server.onClose(() => vite.close())
    },
  }
}
