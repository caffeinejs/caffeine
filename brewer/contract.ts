/** One route, as the server describes it. */
export interface RouteContract {
  method: string
  path: string
  params: unknown
  query: unknown
  headers: unknown
  body: unknown
  output: unknown
  responses: unknown
}

/** The routes of what types a {@link brewer} client: an application, a router, or a union of {@link RouteContract}. */
export type Routes<T> = T extends { readonly __routes?: infer R }
  ? NonNullable<R> extends RouteContract
    ? NonNullable<R>
    : never
  : T extends RouteContract
    ? T
    : never
