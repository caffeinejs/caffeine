import type { NamedToken } from '@caffeinejs/di'

import type { HTTPPlugin } from '../plugin.js'
import { configureRouteGroup } from './registrar/registrar.js'

/**
 * Uses a plugin, or the plugin a container key is bound to, on this controller's routes alone. Several run in the order
 * written, top to bottom.
 */
export function Use(
  plugin: HTTPPlugin | NamedToken<HTTPPlugin>,
): (cls: Function, context: ClassDecoratorContext) => void {
  return (cls, context) => configureRouteGroup(context, cls, spec => spec.use(plugin))
}
