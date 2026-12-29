import {
  type BootstrapKit,
  ErrFeatureNotInstalled,
  type Feature,
  FeatureBuilder,
  type FeatureConfigurer,
  type FeatureConfigureKit,
  kFeatureName,
} from '@caffeinejs/application'
import type { AnyClass } from '@caffeinejs/di'
import { Keys, routeURL, SAFE_METHODS } from '@caffeinejs/http'
import { getRouteGroup } from '@caffeinejs/http/decorators/registrar'
import { errMessage } from '@caffeinejs/std/err'

import { ResilienceRegistry } from '../aop/registry.js'
import { type MethodStages, stagesOf, written } from '../aop/stages.js'
import { ResilienceTransport } from '../aop/transport.js'
import { ErrInvalidOption } from '../errors.js'
import { isClientError } from './http.js'

// Refuses a retry on `route` that replaying the request would make unsafe.
function checkReplay(
  cls: AnyClass,
  path: string,
  route: { readonly name: string | symbol; readonly method: readonly string[]; readonly bodyAs?: string },
  { stages, repeatable }: MethodStages,
  retryableMethods: ReadonlySet<string>,
): void {
  const retry = stages.retry
  if (retry === undefined) {
    return
  }

  const where = `${cls.name}.${String(route.name)}`
  const methods = route.method.map(method => method.toUpperCase())
  if (route.bodyAs === 'stream') {
    throw new ErrInvalidOption(
      errMessage(
        `Cannot retry "${methods.join(',')} ${path}" (${where}): the route reads its body as a stream, which cannot be read twice`,
      )
        .solutions(
          `Move ${written(retry)} to the outbound client method the handler calls`,
          'Read the body as a buffer instead of a stream',
        )
        .reference('@caffeinejs/resilience', ErrInvalidOption)
        .build(),
    )
  }

  const unsafe = repeatable ? undefined : methods.find(method => !retryableMethods.has(method))
  if (unsafe !== undefined) {
    throw new ErrInvalidOption(
      errMessage(`Cannot retry "${unsafe} ${path}" (${where}): ${unsafe} is not a retryable method`)
        .solutions(
          `Move ${written(retry)} to the outbound client method the handler calls`,
          `Declare the handler repeatable with @${retry.decorator}('${retry.preset}', { repeatable: true }) if running it twice is safe`,
          `Allow ${unsafe} with ResilienceHTTP(h => h.retryableMethods(...)) if every ${unsafe} handler is safe to replay`,
        )
        .reference('@caffeinejs/resilience', ErrInvalidOption)
        .build(),
    )
  }
}

// Claims every controller for the replay check below, and tells its client errors apart with isClientError.
class HTTPTransport extends ResilienceTransport {
  readonly label = Keys.CONTROLLER

  isClientError(error: unknown): boolean {
    return isClientError(error)
  }
}

/** What `ResilienceHTTP(h => h.config(...))` takes. */
export interface ResilienceHTTPConfig {
  /**
   * The HTTP methods a handler may retry without declaring itself repeatable. Defaults to `SAFE_METHODS` from
   * `@caffeinejs/http`.
   */
  readonly retryableMethods?: readonly string[]
}

/**
 * Refuses, at `bootstrap()`, a retry on a controller handler that running twice could harm. A retry on a service the
 * handler calls is not checked.
 */
export class ResilienceHTTPBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'resilience-http'

  #config: Partial<ResilienceHTTPConfig> | undefined
  #retryableMethods: readonly string[] | undefined

  config(config: Partial<ResilienceHTTPConfig>): this {
    this.#config = config
    return this
  }

  /**
   * Replaces the methods a handler may retry without declaring itself repeatable, the default ones included:
   * `h.retryableMethods(...SAFE_METHODS, 'PUT')`.
   */
  retryableMethods(...methods: string[]): this {
    this.#retryableMethods = methods
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    kit.container.bind(HTTPTransport, t => t.toSelf().extends(ResilienceTransport))
  }

  protected override bootstrap(kit: BootstrapKit<C>): void {
    if (!kit.container.has(ResilienceRegistry)) {
      throw new ErrFeatureNotInstalled(
        'resilience',
        'Install Resilience() from @caffeinejs/resilience/aop next to ResilienceHTTP()',
      )
    }

    const registry = kit.container.get(ResilienceRegistry)
    const methods = this.#retryableMethods ?? this.#config?.retryableMethods ?? [...SAFE_METHODS]
    const retryableMethods = new Set(methods.map(method => method.toUpperCase()))
    for (const { key, binding } of kit.container.getBindingsByLabel(Keys.CONTROLLER)) {
      // The routes are the key's, as the HTTP package builds them; the handlers that run are the bound class's.
      const group = typeof key === 'function' ? getRouteGroup(key)?.toRouteGroup() : undefined
      const cls = (binding.type ?? key) as AnyClass
      if (group === undefined) {
        continue
      }

      for (const route of group.routes) {
        const path = routeURL(group.prefix, group.path, route.path)
        checkReplay(cls, path, route, stagesOf(cls, route.name, registry), retryableMethods)
      }
    }
  }
}

/**
 * Refuses a retry on a controller handler that running twice could harm, and keeps the client's own errors, as
 * {@link isClientError} tells them, from being retried, counted or answered by a fallback. It needs `Resilience()`.
 *
 * @throws {@link ErrInvalidOption} at `bootstrap()` when a handler carries such a retry.
 */
export function ResilienceHTTP<C = unknown>(configure?: FeatureConfigurer<ResilienceHTTPBuilder<C>, C>): Feature<C> {
  return new ResilienceHTTPBuilder<C>(configure as never)
}
