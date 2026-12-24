import { configureRouteGroup } from '@caffeinejs/http/decorators/registrar'

import { openAPIOptionOf, type APIGroupDetail } from './detail.js'

/**
 * Groups a controller's routes under one OpenAPI tag, and carries whatever should apply to all of them.
 *
 * The tag's description is written once here rather than repeated on every operation: the generator emits a
 * top-level `tags[]` entry from it, which is what a consumer renders as a section heading.
 *
 * ```ts
 * @APIGroup({ name: 'Pets', description: 'Browse and manage pets' })
 * @Controller('/pets', [PetsRepository])
 * export class PetsController { ... }
 * ```
 *
 * The name alone is the common case, so `@APIGroup('Pets')` is accepted as shorthand. Without the decorator
 * the tag is derived from the class name, so a controller only needs it to say something the name does not.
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
