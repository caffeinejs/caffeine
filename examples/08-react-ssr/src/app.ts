import { CaffeineIoC, mod } from '@caffeinejs/di'
import { createWebApplication, csrf } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'

import { NotFoundPage } from './errors/not_found.js'
import { Pages, type FrontEnd } from './front_end/front_end.js'
import { Catalog } from './products/catalog.js'
import { ProductsController } from './products/products.controller.js'

/** The shop: controllers own the routes and the data, and React draws the pages through `frontEnd`. */
export function buildApp(frontEnd: FrontEnd, listen = { host: '127.0.0.1', port: 9030 }) {
  const shop = mod({
    name: 'shop',
    provides: () => [Catalog, ProductsController, NotFoundPage],
    fn: container => {
      container.bind(Pages, t => t.toValue(new Pages(frontEnd)))
    },
  })

  return (
    createWebApplication({ adapter: node(), container: new CaffeineIoC({ modules: [shop] }) })
      .server(() => ({ listen }))
      .errorHandling(e => e.globalHandlers(NotFoundPage))
      // Refuses a review another site posts. The browser says where a request comes from, so the form needs no token.
      .use(csrf())
      .use(frontEnd.plugin)
  )
}
