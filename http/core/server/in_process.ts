import { inProcessPlatform } from './fetch.js'
import type { HTTPServer } from './server.js'

/**
 * `IServer.request` for the engine: the request `new Request(input, init)` builds, answered with no socket. A path
 * names a route of this server, on `http://localhost`. An abort rejects the call while it is pending, and fails the
 * streamed body being read once it has been handed over.
 */
export function requestInProcess(
  server: HTTPServer,
  input: Request | string | URL,
  init?: RequestInit,
): Promise<Response> {
  try {
    // As `fetch` builds it: a `Request` whose body was read is refused with a `TypeError`.
    const request = new Request(
      typeof input === 'string' && input.startsWith('/') ? `http://localhost${input}` : input,
      init,
    )
    const signal = request.signal
    signal.throwIfAborted()

    return new Promise<Response>((resolve, reject) => {
      // Once the answer is handed over this settles nothing: the platform fails the body being read instead.
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      Promise.resolve(server.serve(inProcessPlatform, request, [], true)).then(resolve, reject)
    })
  } catch (err) {
    return Promise.reject(err)
  }
}
