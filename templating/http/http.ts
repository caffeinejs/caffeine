import { ErrConfiguration, Responder, type IContext, type ResponderKit } from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'

import { Templates, type RenderOptions } from '../templates.js'

const kViewLocals: unique symbol = Symbol.for('@caffeinejs/templating:view-locals')

declare module '@caffeinejs/http' {
  interface ContextVariableMap {
    [kViewLocals]?: Record<string, unknown>
  }
  interface RouteOptions {
    /** Read by `View(...)`; set with `.config({ view: { transform: false } })`. */
    view?: ViewRouteOptions
  }
}

export interface ViewRouteOptions {
  /** `false` skips the engine's transform for this route's views. */
  transform?: boolean
}

/**
 * Answers with a rendered template. It needs `Templating()` installed on the application. `name` is a template name,
 * never request input. The content type is `text/html; charset=utf-8` unless the response already has one. Data is the
 * engine's default context, then {@link viewLocals}, then `model`.
 */
export function View(name: string, model?: object, options?: Pick<RenderOptions, 'engine' | 'layout'>): ViewResult {
  return new ViewResult(name, model, options)
}

/** This request's locals: data every `View(...)` it renders gets, under the view's own model, such as what a hook sets. */
export function viewLocals(ctx: IContext): Record<string, unknown> {
  let locals = ctx.vars[kViewLocals]

  if (locals === undefined) {
    locals = {}
    ctx.vars.set(kViewLocals, locals)
  }

  return locals
}

/**
 * A rendered template returned from a handler or an error handler. Not constructed directly — use {@link View}.
 */
class ViewResult extends Responder {
  constructor(
    readonly name: string,
    readonly model?: object,
    readonly options?: Pick<RenderOptions, 'engine' | 'layout'>,
  ) {
    super()
  }

  respond(ctx: IContext, kit: ResponderKit): Promise<string> {
    const templates = kit.container.getOptional(Templates)

    if (templates === undefined) {
      throw new ErrConfiguration(
        errMessage(`Cannot render view "${this.name}": no Templates is bound`)
          .solutions(
            'Install the templating feature: .install(Templating(t => t.add(e => e.engine(handlebarsEngine(handlebars)).loader(fileLoader("views")))))',
          )
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    // A view can render while its route's timeout is being answered, on the same response: the engine drops the view, and
    // a content type it set would land on that answer. One that answers the timeout itself starts expired.
    const expired = ctx.expired

    return templates
      .render(
        this.name,
        { ...ctx.vars[kViewLocals], ...this.model },
        { engine: this.options?.engine, layout: this.options?.layout, transform: ctx.options.view?.transform },
      )
      .then(markup => {
        if ((expired || !ctx.expired) && !ctx.hasHeader('content-type')) {
          ctx.header('content-type', 'text/html; charset=utf-8')
        }

        return markup
      })
  }
}
