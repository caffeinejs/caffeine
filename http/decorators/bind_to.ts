import { kBindTo } from '../binding.js'
import { configureRouteGroup } from './registrar/registrar.js'

/**
 * Binds a controller to the listener added under `name`, which serves its routes in place of the application's own
 * server. Start-up fails for a name no listener has.
 */
export function BindTo(name: string): (target: Function, context: ClassDecoratorContext) => void {
  return (target, context) =>
    configureRouteGroup(context, target, group => {
      group.label(kBindTo, name)
    })
}
