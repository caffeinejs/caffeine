import { fileURLToPath } from 'node:url'

import { CaffeineIoC, mod } from '@caffeinejs/di'
import { createWebApplication, csrf, type HTTPPluginConfigurer } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { vite, type ViteBuilder } from '@caffeinejs/vite'

import { NotFoundPage } from './errors/not_found.js'
import { Pages } from './pages.js'
import { Catalog } from './products/catalog.js'
import { ProductsController } from './products/products.controller.js'

/** The example's directory: it holds `vite.config.ts`, and the repository's test run has another working directory. */
const ROOT = fileURLToPath(new URL('..', import.meta.url))

export interface ShopOptions {
  readonly listen?: { host: string; port: number }
  /** Sets how the front end is served. */
  readonly front?: HTTPPluginConfigurer<ViteBuilder>
}

/** The shop: controllers own the routes and the data, and React draws the pages through `frontEnd`. */
export function buildApp({ listen = { host: '127.0.0.1', port: 9030 }, front }: ShopOptions = {}) {
  const shop = mod({
    name: 'shop',
    provides: () => [Catalog, Pages, ProductsController, NotFoundPage],
  })

  return (
    createWebApplication({ adapter: node(), container: new CaffeineIoC({ modules: [shop] }) })
      .server(() => ({ listen }))
      .errorHandling(e => e.globalHandlers(NotFoundPage))
      // Refuses a review another site posts. The browser says where a request comes from, so the form needs no token.
      .use(csrf())
      .use(
        vite((v, context) => {
          v.root(ROOT)
          front?.(v, context)
        }),
      )
  )
}
