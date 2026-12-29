import { configureRouteGroup } from '@caffeinejs/http/decorators/registrar'

import { openAPIOptionOf, type APIGroupDetail } from './detail.js'

/**
 * Groups a controller's routes under one tag of the document, with what applies to each of them. Without it, the tag is
 * the class name less a trailing `Controller`.
 */
export function APIGroup(detail: APIGroupDetail | string) {
  const { security, servers, responses, hidden, ...described }: APIGroupDetail =
    typeof detail === 'string' ? { name: detail } : detail
  const openapi = openAPIOptionOf({ security, servers, responses })

  return function (target: Function, context: ClassDecoratorContext): void {
    configureRouteGroup(context, target, group => {
      group.detail({ ...described, internal: hidden })

      if (openapi !== undefined) {
        group.options({ openapi })
      }
    })
  }
}
