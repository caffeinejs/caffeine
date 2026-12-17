import type { IContext } from '@caffeinejs/http'
import { configurationError } from '@caffeinejs/http/platform'

/** What a page needs from the front end. */
export interface FrontEnd<S = unknown> {
  /** The module `caffeine({ server })` names: the latest edit in development, the built file in production. */
  readonly server: S
  /** URLs of the module scripts the page runs, in order. */
  readonly scripts: readonly string[]
  /** URLs of the stylesheets the page links, in order. */
  readonly styles: readonly string[]
  /** URLs of the scripts `scripts` import, for `<link rel="modulepreload">`. Empty in development. */
  readonly preloads: readonly string[]
}

export type LoadFrontEnd = () => Promise<FrontEnd>

export const kFrontEnd: unique symbol = Symbol('caffeine.vite.front-end')

declare module '@caffeinejs/http' {
  interface ContextVariableMap {
    /** Written by `vite()` for `frontEnd(ctx)`. */
    [kFrontEnd]?: LoadFrontEnd
  }
}

/**
 * The front end `vite()` serves, for a page a handler renders: call it on each request.
 *
 * `S` is the type of the module `caffeine({ server })` names, such as `typeof ServerEntry`. It is not checked.
 *
 * @throws ErrConfiguration when `vite()` is not installed on the server
 */
export async function frontEnd<S = unknown>(
  ctx: IContext<object, object, object, object, object, unknown>,
): Promise<FrontEnd<S>> {
  const load = ctx.vars[kFrontEnd]
  if (load === undefined) {
    throw configurationError(
      `Cannot load the front end for "${ctx.req.method} ${ctx.req.path}": vite() is not installed on the server`,
      'Add .use(vite()) from @caffeinejs/vite to the application',
    )
  }

  return (await load()) as FrontEnd<S>
}
