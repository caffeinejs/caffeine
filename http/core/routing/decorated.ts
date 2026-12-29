import { Container, Ctor, InjectionToken, Provider, Scopes } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { getRouteGroup, hookDecoratorName } from '../../decorators/registrar/registrar.js'
import { Keys } from '../../symbols.js'
import { ErrCaffeineWebApplication, ErrConfiguration, resolveByErrorChain } from '../error/index.js'
import { follow, isThenable, REQUEST_HOOK_NAMES } from '../lifecycle/lifecycle.js'
import type { AuthoredHooks } from '../lifecycle/route_definition.js'
import type { RouteGroupMeta } from './compile.js'
import { kErrorUnhandled, type RouteDispatch, type RouteGroupErrorHandler } from './route.js'
import type { DeclaredRouteGroup, RouteSource } from './routing.js'
import type { RouteSpec, RouteGroupSpec } from './spec.js'

/** The instance a route is dispatched on, as the engine stashes it for the request. */
interface RequestWithTarget {
  routeTarget: ControllerInstance | null
}

type ControllerInstance = Record<string | symbol, (...args: unknown[]) => unknown>

/**
 * The routes declared with `@Controller` and the verb decorators.
 *
 * This is the only place that knows a route may live on a class: it reads the decorator registry, resolves the
 * controller from the container, and turns each method key into a dispatch. Everything downstream — the
 * compiler, the engine, the error handler — sees routes with no class in them.
 */
export class ControllerRouteSource<R = unknown> implements RouteSource<R> {
  readonly name = 'controller'

  collect(container: Container): DeclaredRouteGroup<R>[] {
    return container.getBindingsByLabel(Keys.CONTROLLER).map(({ key, binding }) => {
      // `@Controller` registers a class's route definition under the class itself: any other key has none.
      if (typeof key !== 'function') {
        throw missingRouteDefinition(String(key))
      }

      const rd = getRouteGroup(key)
      if (rd === undefined) {
        throw missingRouteDefinition(key.name)
      }

      const spec = rd.toRouteGroup<R>()

      return {
        name: key.name,
        spec,
        // Deferred: a controller resolves its instance here, and one no server selects is never instantiated.
        meta: () =>
          controllerMeta<R>(
            spec,
            key,
            binding.scopeID === Scopes.SINGLETON,
            container.wrap(key as InjectionToken<ControllerInstance>),
          ),
        // A controller's routes live under its prefix plus its path.
        scopes: [{ key, path: (spec.prefix ?? '') + spec.path }],
      }
    })
  }
}

/**
 * What a controller's routes run with besides their spec, for the routers its plugins mount: its instance for the
 * request, its hook methods and its `@Catch` methods. The routers keep their own handlers.
 */
export function controllerSetup<R>(
  key: Function,
  spec: RouteGroupSpec<R>,
  container: Container,
): Pick<RouteGroupMeta<R>, 'onRequest' | 'handleError' | 'methodHooks'> {
  const binding = container.getBinding(key as InjectionToken<ControllerInstance>)
  const { onRequest, handleError, methodHooks } = controllerMeta<R>(
    spec,
    key,
    binding?.scopeID === Scopes.SINGLETON,
    container.wrap(key as InjectionToken<ControllerInstance>),
  )

  return { onRequest, handleError, methodHooks }
}

function missingRouteDefinition(name: string): ErrCaffeineWebApplication {
  return new ErrCaffeineWebApplication(
    errMessage(`Cannot build router: no route definition found for router "${name}"`)
      .solutions('Decorate the class with "@Controller(...)", or bind it without the "Keys.CONTROLLER" label')
      .reference('@caffeinejs/http', ErrCaffeineWebApplication)
      .build(),
    'ERR_HTTP_MISSING_ROUTER',
  )
}

function controllerMeta<R>(
  spec: RouteGroupSpec<R>,
  key: Function,
  isSingleton: boolean,
  provider: Provider<ControllerInstance>,
): RouteGroupMeta<R> {
  const name = key.name
  const errorHandlers = buildErrorHandlerMap(spec.errorHandlers, name, new Set(spec.routes.map(route => route.name)))
  const methodHooks = buildMethodHooks(spec, name)

  // The `@Catch` and hook method forms need the controller instance the route runs on, so when either is in play the
  // instance is resolved once per request (inside the live request scope) and reused by the route dispatch — correct
  // for transient scope, where a second `get()` would be a second instance.
  if (errorHandlers === undefined && methodHooks === undefined) {
    return {
      name,
      target: key,
      dispatch: route => directDispatch(route, isSingleton, provider),
    }
  }

  const ref = isSingleton ? provider.get() : null

  return {
    name,
    target: key,
    onRequest: (req, _res, done) => {
      ;(req as RequestWithTarget).routeTarget = ref ?? provider.get()
      done()
    },
    handleError: errorHandlers === undefined ? undefined : sharedTargetErrorHandler<R>(errorHandlers),
    methodHooks,
    dispatch: route => sharedTargetDispatch<R>(route),
  }
}

/** Dispatch straight onto the controller, for a group with no `@Catch` methods to share an instance with. */
function directDispatch<R>(
  route: RouteSpec<R>,
  isSingleton: boolean,
  provider: Provider<ControllerInstance>,
): RouteDispatch<R, unknown> {
  const handlerKey = route.name

  if (isSingleton) {
    // Resolved and bound while the route is being registered: a singleton controller cannot change, so
    // nothing about the lookup belongs in the request path.
    const ref = provider.get()
    const fn = (ref[handlerKey] as (...args: unknown[]) => unknown).bind(ref)

    return compilers => compilers.handler(route.parameters, fn)
  }

  return compilers =>
    compilers.handler(route.parameters, (...args) => {
      const ctrl = provider.get()
      return (ctrl[handlerKey] as (...args: unknown[]) => unknown).apply(ctrl, args)
    })
}

/** Dispatch onto the instance the group's `onRequest` resolved, so the error handler sees the same one. */
function sharedTargetDispatch<R>(route: RouteSpec<R>): RouteDispatch<R, unknown> {
  const handlerKey = route.name

  return compilers => {
    const pickArgs = compilers.args(route.parameters)

    return (req, res) => {
      const instance = (req as RequestWithTarget).routeTarget!
      const args = pickArgs(req, res)

      return isThenable(args)
        ? follow(req as object, args, list =>
            (instance[handlerKey] as (...args: unknown[]) => unknown).apply(instance, list),
          )
        : (instance[handlerKey] as (...args: unknown[]) => unknown).apply(instance, args)
    }
  }
}

function sharedTargetErrorHandler<R>(errorHandlers: Map<Ctor<Error>, string | symbol>): RouteGroupErrorHandler<R> {
  return (req, ctx, err) => {
    // Null when the error came from a hook that ran before the group's own — a rejected authentication, say.
    // There is no instance to dispatch on, so the error belongs to the application-wide handler.
    const instance = (req as RequestWithTarget).routeTarget
    if (instance === null) {
      return kErrorUnhandled
    }

    const methodKey = resolveByErrorChain(errorHandlers, err)
    if (methodKey === undefined) {
      return kErrorUnhandled
    }

    return instance[methodKey].apply(instance, [ctx, err])
  }
}

// Converts the raw per-controller error-handler list into a lookup map, rejecting two handlers for
// the same error type. Runs at build (app.bootstrap()), so the throw is observable, not an import crash.
function buildErrorHandlerMap(
  handlers: Array<[Ctor<Error>, string | symbol]> | undefined,
  controller: string,
  routeHandlers: Set<string | symbol>,
): Map<Ctor<Error>, string | symbol> | undefined {
  if (!handlers?.length) {
    return undefined
  }

  const map = new Map<Ctor<Error>, string | symbol>()
  for (const [errorType, methodKey] of handlers) {
    if (routeHandlers.has(methodKey)) {
      throw new ErrConfiguration(
        errMessage(`Method "${String(methodKey)}" in "${controller}" cannot be both a route and an error handler`)
          .solutions(`Move the "@Catch(${errorType.name})" handler to a method without a route verb decorator`)
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    if (map.has(errorType)) {
      throw new ErrConfiguration(
        errMessage(
          `Ambiguous controller error handler: multiple handlers registered for "${errorType.name}" in "${controller}"`,
        )
          .solutions(`Keep a single "@Catch(${errorType.name})" method per controller`)
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    map.set(errorType, methodKey)
  }

  return map
}

/**
 * A controller's hook methods as hooks every route of it runs, after its class-level ones, on the instance the group's
 * `onRequest` resolved. The server runs none for a request that reached no instance: see {@link IRouteGroup.methodHooks}.
 *
 * Refuses a hook method that is also a route, and a route method carrying a hook decorator but no verb. Runs at build
 * (app.bootstrap()), so the throw is observable, not an import crash.
 */
function buildMethodHooks<R>(spec: RouteGroupSpec<R>, controller: string): AuthoredHooks | undefined {
  const verbless = spec.routes.find(route => route.method.length === 0 && route.hooks !== undefined)
  if (verbless !== undefined) {
    throw new ErrConfiguration(
      errMessage(`Method "${String(verbless.name)}" in "${controller}" has a hook decorator but is no route`)
        .solutions(
          'Add a route verb decorator such as @Get(...)',
          'Or put the hook decorator on the class to cover every route',
        )
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  const methods = spec.methodHooks
  if (!methods?.length) {
    return undefined
  }

  const routes = new Set(spec.routes.filter(route => route.method.length > 0).map(route => route.name))
  const hooks: Record<string, unknown[]> = {}
  for (const point of REQUEST_HOOK_NAMES) {
    hooks[point] = []
  }

  for (const [point, key] of methods) {
    if (routes.has(key)) {
      throw new ErrConfiguration(
        errMessage(`Method "${String(key)}" in "${controller}" cannot be both a route and a hook`)
          .solutions(`Move the "@${hookDecoratorName(point)}()" hook to a method without a route verb decorator`)
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    // Under the method's own name, which `route.trace` is told. The engine's context is the request the instance is on.
    const hook: ControllerInstance = {
      [key]: (ctx: unknown, arg: unknown) => (ctx as RequestWithTarget).routeTarget![key](ctx, arg),
    }
    hooks[point].push(hook[key])
  }

  return hooks
}
