import type { ParameterPickOptions } from '@caffeinejs/application/framework'

import { adopt, follow } from '../lifecycle/lifecycle.js'
import { buildPicker, compileArgsWith, compileHandlerWith } from '../routing/parameters.js'
import type { IRouteCompilers } from '../routing/route.js'
import type { Context } from './context.js'
import { configurationError } from './error.js'

type Picker = (ctx: Context) => unknown

/**
 * The parameter compilers of the engine, routes compiled against its Context. `res` is opaque to a route source, so
 * each compiled function is re-typed here.
 */
export const engineCompilers: IRouteCompilers<Context> = {
  handler: (parameters, fn) => {
    if (!parameters.some(p => p.async === true)) {
      return compileHandlerWith<Context, unknown>(parameters, fn, basePicker) as (req: Context, res: unknown) => unknown
    }

    // An argument read asynchronously can settle after the route timeout expired the request, while its 503 is still
    // on its way: the handler does not start then.
    if (parameters.length === 1) {
      // One asynchronous argument settles alone: no list to gather.
      const pick = buildPicker<Context, unknown>(parameters[0], basePicker)
      return (req: Context, res: unknown) =>
        follow(req, adopt(pick(req, res)), value => (req.expired ? undefined : fn(value)))
    }

    const args = compileArgsWith<Context, unknown>(parameters, basePicker)
    return (req: Context, res: unknown) =>
      follow(req, adopt(args(req, res)), list => (req.expired ? undefined : fn(...list)))
  },
  args: parameters => {
    const args = compileArgsWith<Context, unknown>(parameters, basePicker) as (
      req: Context,
      res: unknown,
    ) => unknown[] | Promise<unknown[]>
    if (!parameters.some(p => p.async === true)) {
      return args
    }

    // As above, for a dispatch that calls the method itself: it is handed the reason the request ended, not arguments.
    return (req: Context, res: unknown) =>
      follow(req, adopt(args(req, res)), list => {
        if (req.expired) {
          throw req.signal.reason
        }

        return list
      })
  },
}

/** The port `host` names, or `null` when it names none. Handles `[::1]:8080`. */
export function portOf(host: string): number | null {
  const colon = host.lastIndexOf(':')

  // An IPv6 literal's own colons sit inside its brackets.
  if (colon === -1 || colon < host.lastIndexOf(']')) {
    return null
  }

  const port = Number(host.slice(colon + 1))

  return Number.isInteger(port) && host.length > colon + 1 ? port : null
}

// What each built-in pick reads off the engine's context.
function basePicker(p: ParameterPickOptions<Context>): Picker {
  const field = p.name

  switch (p.type) {
    case 'query':
      return field ? ctx => ctx.req.query()[field] : ctx => ctx.req.query()
    case 'params':
      return field ? ctx => ctx.req.param(field) : ctx => ctx.req.param()
    case 'header':
      return field ? ctx => ctx.req.header(field) : ctx => ctx.req.header()
    case 'body':
      return ctx => ctx.req.body()
    case 'context':
      return ctx => ctx
    case 'user':
      return ctx => ctx.user
    case 'method':
      return ctx => ctx.req.method
    case 'url':
      return ctx => ctx.req.url
    case 'path':
      return ctx => ctx.req.path
    case 'signal':
      return ctx => ctx.signal
    case 'port':
      return ctx => portOf(ctx.req.host)
    case 'address':
      return ctx => ctx.remoteAddress
    case 'cookie':
      return field ? ctx => ctx.req.cookie(field) : ctx => ctx.req.cookie()
    case 'cookie:signed':
      return field ? ctx => ctx.req.signedCookie(field) : ctx => ctx.req.signedCookie()
    default:
      throw configurationError(
        `Cannot compile a parameter of type "${String(p.type)}": no picker reads it`,
        'Pick it with $p.pick(ctx => ...)',
      )
  }
}
