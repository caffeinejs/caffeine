import { ErrFetchyInvalidDecoratorTarget } from '../errors.js'
import { configureClass } from './registrar/registrar.js'

/**
 * Marks a class as an API client for `Fetchy.create()`. `path` prefixes the path of every operation, inherited ones
 * included, and replaces the one a base class sets.
 */
export function API(path?: string) {
  return function (_target: Function, context: ClassDecoratorContext): void {
    if (context.kind !== 'class') {
      throw new ErrFetchyInvalidDecoratorTarget('API', 'a class')
    }

    configureClass(context, spec => {
      spec.api()

      if (path !== undefined) {
        spec.path(path)
      }
    })
  }
}
