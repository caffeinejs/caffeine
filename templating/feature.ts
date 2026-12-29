import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { TemplatingBuilder } from './builder.js'

/** The callback an application writes to configure the templating feature. */
export type TemplatingConfigurer<C = unknown> = FeatureConfigurer<TemplatingBuilder<C>, C>

/**
 * Installs template engines, which the injected `Templates` renders with.
 *
 * @example
 * app.install(Templating(t => t.add(e => e.engine(handlebarsEngine(handlebars)).loader(fileLoader('views')))))
 */
export function Templating<C = unknown>(configure: TemplatingConfigurer<C>): Feature<C> {
  return new TemplatingBuilder<C>(configure)
}
