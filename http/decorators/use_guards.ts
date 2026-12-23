import { ErrInvalidDecorator, type InjectionToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { Guard } from '../core/guards/guard.js'
import { defineClassOrMemberDecorator } from './_decorator_util.js'
import { configureRoute, configureRouteGroup } from './registrar/registrar.js'

/**
 * Attaches one or more container-managed {@link Guard} classes to a controller or a single route. They run once the
 * request's body is read, before the request is validated.
 *
 * Guards are referenced by class or by a name given with `@Named`, and are resolved through the
 * container. Execution order is global (`.install(Guards(g => g.global(...)))`), then controller, then method.
 * All must allow the request; the first denial wins. A guard listed more than once for a route runs once,
 * at its first position.
 *
 * @param guards - Guard classes, or `@Named` identifiers of Guard classes. At least one is required.
 */
export function UseGuards(...guards: InjectionToken<Guard>[]) {
  if (guards.length === 0) {
    throw new ErrInvalidDecorator(
      errMessage(`@${UseGuards.name}() requires at least one guard`)
        .reference('@caffeinejs/di', ErrInvalidDecorator)
        .build(),
    )
  }

  return defineClassOrMemberDecorator(
    (target, context) => configureRouteGroup(context, target, spec => spec.guards(guards)),
    context => configureRoute(context, spec => spec.guards(guards)),
  )
}
