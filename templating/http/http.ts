import { ErrConfiguration, Responder, type IContext, type ResponderKit } from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'

import { Templates, type RenderOptions } from '../templates.js'

const kViewLocals: unique symbol = Symbol.for('@caffeinejs/templating:view-locals')

declare module '@caffeinejs/http' {
  interface ContextVariableMap {
    [kViewLocals]?: Record<string, unknown>
  }
  interface RouteOptions {
    /** Settings of the views this route answers with. */
    view?: ViewRouteOptions
  }
}

export interface ViewRouteOptions {
  /** `false` skips the engine's transform for this route's views. */
  transform?: boolean
}

/**
 * Answers with a rendered template. Never take `name` from request input: it would choose which template is rendered.
 */
export function View(name: string, model?: object, options?: Pick<RenderOptions, 'engine' | 'layout'>): ViewResult {
  return new ViewResult(name, model, options)
}

/**
 * Data every `View(...)` of this request gets: add keys to it, such as in a hook. A key in the view's own model wins.
 */
export function viewLocals(ctx: IContext): Record<string, unknown> {
  let locals = ctx.vars[kViewLocals]

  if (locals === undefined) {
    locals = {}
    ctx.vars.set(kViewLocals, locals)
  }

  return locals
}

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
