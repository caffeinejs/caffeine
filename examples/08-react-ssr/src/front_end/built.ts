import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { staticFiles } from '@caffeinejs/static'
import type { Manifest } from 'vite'

import type * as ServerEntry from '../../web/shell/entry-server.js'
import type { FrontEnd } from './front_end.js'

/** Where `npm run build` writes. */
const DIST = fileURLToPath(new URL('../../dist', import.meta.url))

const CLIENT_ENTRY = 'web/shell/entry-client.tsx'

/** The front end `vite build` wrote: its files are served from here, and Vite's manifest names them. */
export async function builtFrontEnd(directory = DIST): Promise<FrontEnd> {
  const client = join(directory, 'client')
  const manifest = JSON.parse(await readFile(join(client, '.vite/manifest.json'), 'utf8')) as Manifest
  const entry = manifest[CLIENT_ENTRY]!
  const styles = manifest['web/styles.css']!

  const loaded = {
    entry: (await import(
      /* @vite-ignore */ pathToFileURL(join(directory, 'server/entry-server.js')).href
    )) as typeof ServerEntry,
    scripts: [`/${entry.file}`],
    stylesheets: [styles.file, ...stylesOf(manifest, CLIENT_ENTRY)].map(file => `/${file}`),
  }

  return {
    load: async () => loaded,
    start: () => Promise.resolve(),
    // Vite names every file under `assets/` after its content, so a browser may keep it for good.
    plugin: staticFiles(s => s.serve(client, { anonymous: true, immutable: ['assets/**'] })),
  }
}

/**
 * The CSS that components import, which Vite takes out of the scripts: `source`'s own, after that of every chunk it
 * imports, as the styles apply in development.
 */
function stylesOf(manifest: Manifest, source: string, seen = new Set<string>()): string[] {
  if (seen.has(source)) {
    return []
  }
  seen.add(source)

  const { imports = [], css = [] } = manifest[source]!

  return [...new Set([...imports.flatMap(chunk => stylesOf(manifest, chunk, seen)), ...css])]
}
