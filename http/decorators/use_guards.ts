import { ErrInvalidDecorator } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { GuardRef } from '../core/guards/guard.js'
import { defineClassOrMemberDecorator } from './_decorator_util.js'
import { configureRoute, configureRouteGroup } from './registrar/registrar.js'

/**
 * Attaches guards to a controller or a route: guard classes, the names `@Named` gave them, or functions handed the
 * context. All of them must allow the request.
 *
 * @throws ErrInvalidDecorator when no guard is given.
 */
export function UseGuards(...guards: GuardRef[]) {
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
