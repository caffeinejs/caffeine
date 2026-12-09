import type { NamedToken } from '@caffeinejs/di'

import type { HTTPPlugin } from '../plugin.js'
import { configureRouteGroup } from './registrar/registrar.js'

/**
 * Uses a plugin, or the plugin a container key is bound to, in front of this controller's routes and nowhere else: the
 * controller counterpart of `router.use(...)`.
 *
 * Several run in the order written, top to bottom. A plugin runs during start-up on the server serving the controller,
 * after that server's routers' plugins, with `context.server` scoped to the controller: the hooks it adds run in front
 * of this controller's routes, and what it mounts nests under the controller.
 *
 * A controller is declared without knowing which application it will be resolved into, so the configuration there is
 * typed `unknown`.
 *
 * ```ts
 * @Use(authentication(g => g.name('admin')))
 * @Controller('/admin')
 * class AdminController {}
 * ```
 */
export function Use(
  plugin: HTTPPlugin | NamedToken<HTTPPlugin>,
): (cls: Function, context: ClassDecoratorContext) => void {
  return (cls, context) => configureRouteGroup(context, cls, spec => spec.use(plugin))
}
