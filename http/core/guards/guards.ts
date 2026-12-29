import { kFeatureConfigure, kFeatureName, type Feature, type FeatureConfigureKit } from '@caffeinejs/application'
import { Scopes } from '@caffeinejs/di'

import { toRouteGuards, type GuardRef, type RouteGuard } from './guard.js'
import { kGlobalGuards } from './keys.js'

/** Collects the guards that run on every route. A guard class must already be bound in the container. */
export class GuardsBuilder implements Feature {
  readonly [kFeatureName] = 'guards'

  readonly #guards: RouteGuard[] = []

  global(guard: GuardRef, ...guards: GuardRef[]): this {
    this.#guards.push(...toRouteGuards([guard, ...guards]))
    return this
  }

  [kFeatureConfigure](kit: FeatureConfigureKit): void {
    kit.container.bind(kGlobalGuards, t => t.toValue(this.#guards).lifetime(Scopes.SINGLETON).internal())
  }
}

/** Installs guards that run on every route: `.install(Guards(g => g.global(RolesGuard)))`. */
export function Guards(configure: (guards: GuardsBuilder) => void): Feature {
  const builder = new GuardsBuilder()
  configure(builder)
  return builder
}
