import { fileURLToPath } from 'node:url'

import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { staticFiles } from '@caffeinejs/static'

/** The site VitePress built and `caffeine static build` listed: `npm run build:site` writes it. */
export const SITE = fileURLToPath(new URL('../site/.vitepress/dist', import.meta.url))

/**
 * The blog: one static mount, and nothing else.
 *
 * - `negotiate` gives each post one URL without an extension, `/posts/hello-caffeine`, answered from
 *   `hello-caffeine.html` or `hello-caffeine.md` by the request's `Accept`. HTML comes first, so a client that names
 *   neither gets the page.
 * - The compressed variants (br, gzip, zstd) come from the manifest the build wrote. A whole-file response uses the
 *   encoding the request's `Accept-Encoding` weights highest, the smallest variant among equal weights; a `Range`
 *   request is answered from the uncompressed file. No byte is compressed at request time.
 * - `immutable` pins VitePress's content-hashed `assets/` for a year; pages and images are revalidated on every use.
 * - `anonymous` lets shared caches store the answers, since they are the same for every reader.
 */
export function buildApp(site = SITE, listen = { host: '127.0.0.1', port: 9020 }) {
  return createWebApplication({ adapter: node() })
    .server(() => ({ listen }))
    .use(
      staticFiles(s =>
        s.serve(site, { anonymous: true, immutable: ['assets/**'], negotiate: { extensions: ['.html', '.md'] } }),
      ),
    )
}
