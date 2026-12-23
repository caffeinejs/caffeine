import { kFeatureConfigure, kFeatureName, type Feature, type FeatureConfigureKit } from '@caffeinejs/application'
import { Scopes, type InjectionToken } from '@caffeinejs/di'

import type { Guard } from './guard.js'
import { kGlobalGuards } from './keys.js'

/**
 * Records the tokens of guards that run on every route. Does not bind the classes — they must already
 * be in the container (`@Injectable()` or `container.bind(X)`).
 *
 * Order of {@link GuardsBuilder.global} is global execution order, before controller- and method-level `@UseGuards`.
 *
 * A guard listed more than once for a route runs once, at its first position.
 */
export class GuardsBuilder implements Feature {
  readonly [kFeatureName] = 'guards'

  readonly #keys: InjectionToken<Guard>[] = []

  global(key: InjectionToken<Guard>, ...keys: InjectionToken<Guard>[]): this {
    this.#keys.push(key, ...keys)
    return this
  }

  [kFeatureConfigure](kit: FeatureConfigureKit): void {
    kit.container.bind(kGlobalGuards, t => t.toValue(this.#keys).lifetime(Scopes.SINGLETON).internal())
  }
}

/**
 * The global-guards feature: the container Keys of guards that run on every route, in registration order,
 * before controller- and method-level `@UseGuards`. They run once the request's body is read: see {@link Guard}.
 *
 * The callback runs immediately: guards have nothing to read from the configuration tree, so there is no
 * `(g, kit)` callback — unlike `Authentication((a, kit) => …)`. Installing it is not required for
 * `@UseGuards` on controllers.
 *
 * ```ts
 * .install(Guards(g => g.global(RolesGuard, kNamedAuthGuard)))
 * ```
 */
export function Guards(configure: (guards: GuardsBuilder) => void): Feature {
  const builder = new GuardsBuilder()
  configure(builder)
  return builder
}
