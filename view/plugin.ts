import { ErrFeatureNotInstalled } from '@caffeinejs/application'
import type { HTTPPlugin } from '@caffeinejs/http'
import { Templates } from '@caffeinejs/templating'

import { kViewTemplates } from './view.js'

/**
 * Renders `View(...)` through the application's `Templates`, for the routes it covers: `.use(view())`. On the
 * application it also covers a request no route matched, and every error answered under it.
 * @throws ErrFeatureNotInstalled at start-up without `Templating()`.
 */
export function view<C = unknown>(): HTTPPlugin<C> {
  return {
    register(context) {
      if (!context.hasFeature('templating')) {
        throw new ErrFeatureNotInstalled(
          'templating',
          'Install it on the application: ".install(Templating(t => t.add(e => e.engine(handlebarsEngine(handlebars)).loader(fileLoader(\'views\')))))"',
        )
      }

      const templates = context.container.get(Templates)

      context.server.hook('onRequest', ctx => {
        ctx.vars.set(kViewTemplates, templates)
      })
      context.server.hook('onError', ctx => {
        ctx.vars.set(kViewTemplates, templates)
      })
    },
  }
}
