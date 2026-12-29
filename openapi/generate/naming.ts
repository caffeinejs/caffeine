import type { Route, RouteGroup } from '@caffeinejs/http'

/** The name of a route group without a trailing `Controller`. */
export function routerBaseName(router: RouteGroup): string {
  return router.name.replace(/Controller$/, '') || router.name
}

/** The `operationId` of a route that sets none, such as `Pets_list`. */
export function defaultOperationId(route: Route): string {
  return `${routerBaseName(route.group)}_${String(route.name)}`
}

/** Where an operation is defined, for error messages: `PetsController.list`. */
export function operationSite(route: Route): string {
  return `${route.group.name}.${String(route.name)}`
}
