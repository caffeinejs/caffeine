/**
 * Runs around every request a client sends and resolves with its response. To call `next` more than once, hand it a
 * `request.clone()` on every attempt but the last.
 */
export type Interceptor = (request: Request, next: (request: Request) => Promise<Response>) => Promise<Response>

// The interceptors around `transport`, the first outermost. Each hop is async, so an interceptor that throws rejects the
// `next` the one before it awaits, rather than throwing past it.
export function intercept(
  interceptors: readonly Interceptor[],
  transport: (request: Request) => Promise<Response>,
): (request: Request) => Promise<Response> {
  const hop =
    (index: number) =>
    async (request: Request): Promise<Response> =>
      index < interceptors.length ? interceptors[index]!(request, hop(index + 1)) : transport(request)

  return hop(0)
}
