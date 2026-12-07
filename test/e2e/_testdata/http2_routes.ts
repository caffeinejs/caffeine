import { Router } from '@caffeinejs/http'
import { KiB } from '@caffeinejs/std/bytes'
import { testTLS } from '@caffeinejs/testing/tls'

/** The transports the HTTP/2 e2e spec drives: HTTP/2 cleartext with prior knowledge, HTTP/2 over TLS, HTTP/1.1. */
export type Transport = 'h2c' | 'h2' | 'http1'

/** Server settings for `transport`, the same on `node()` and `bun()`. */
export function http2Settings(transport: Transport): { http2?: boolean; https?: { key: string; cert: string } } {
  switch (transport) {
    case 'h2c':
      return { http2: true }
    case 'h2':
      return { http2: true, https: testTLS() }
    case 'http1':
      return {}
  }
}

/** The routes the HTTP/2 e2e spec calls: the request's field names, its host, and the size of an upload. */
export function http2Routes(): Router<any, any, any, any, any> {
  const routes = new Router('/')
  routes.get('/fields').handler(ctx => Object.keys(ctx.req.header()).sort())
  routes.get('/host').handler(ctx => ctx.req.host)
  routes
    .post('/upload')
    .bodyLimit(64 * KiB)
    .body('buffer')
    .handler(ctx => String((ctx.req.body() as Uint8Array).byteLength))
  return routes
}
