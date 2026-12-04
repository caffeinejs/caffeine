import { ErrFeatureNotInstalled } from '@caffeinejs/application'
import { ErrConfiguration, type HTTPPlugin } from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'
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

      const templates = context.container.getOptional(Templates)
      if (templates === undefined) {
        throw new ErrConfiguration(
          errMessage('Cannot register view(): the "templating" feature bound no Templates')
            .solutions(
              'Install the Templating() feature from @caffeinejs/templating: .install(Templating(t => t.add(...)))',
              'Remove the other feature named "templating", which takes the name Templating() needs',
            )
            .reference('@caffeinejs/http', ErrConfiguration)
            .build(),
        )
      }

      context.server.hook('onRequest', ctx => {
        ctx.vars.set(kViewTemplates, templates)
      })
      context.server.hook('onError', ctx => {
        ctx.vars.set(kViewTemplates, templates)
      })
    },
  }
}
