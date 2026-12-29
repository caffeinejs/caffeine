import { configureRoute } from '@caffeinejs/http/decorators/registrar'

import { openAPIOptionOf, type OperationDetail } from './detail.js'

/**
 * Documents a route with what its path, its schema and its other decorators do not say, such as a summary. What it sets
 * wins over what the document derives from them.
 */
export function Operation(detail: OperationDetail) {
  const { summary, description, operationId, tags, deprecated, externalDocs, hidden } = detail
  const openapi = openAPIOptionOf(detail)

  return function (_target: unknown, context: ClassMethodDecoratorContext): void {
    configureRoute(context, route => {
      route.detail({ summary, description, operationId, tags, deprecated, externalDocs, internal: hidden })

      if (openapi !== undefined) {
        route.options({ openapi })
      }
    })
  }
}
