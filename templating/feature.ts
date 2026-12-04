import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { TemplatingBuilder } from './builder.js'

/** The callback an application writes to configure the templating feature. */
export type TemplatingConfigurer<C = unknown> = FeatureConfigurer<TemplatingBuilder<C>, C>

/**
 * Installs named template engines and binds `Templates`, which renders with them:
 * `.install(Templating(t => t.add(e => e.engine(handlebarsEngine(handlebars)).loader(fileLoader('views')))))`.
 */
export function Templating<C = unknown>(configure: TemplatingConfigurer<C>): Feature<C> {
  return new TemplatingBuilder<C>(configure)
}
