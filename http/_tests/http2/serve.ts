// The suite's servers, on the adapter `platform/node.testkit.ts` hands back: `node()` under the Node project and `bun()`
// under the Bun one, whose `ADAPTER` names it. The protocol settings follow each adapter's own keys.
import { readFileSync } from 'node:fs'
import type { SecureClientSessionOptions } from 'node:http2'

import { Second } from '@caffeinejs/std/duration'

import { createWebApplication, type WebApplication } from '../../application.js'
import { ADAPTER, node, type NodeAdapter } from '../../platform/node.testkit.js'

type Settings = NonNullable<NodeAdapter['__types']>['settings']

export type Transport = 'h2c' | 'h2'

export const TRANSPORTS: readonly Transport[] = ['h2c', 'h2']

export const KEY = readFileSync(new URL('../_testdata/tls/localhost.key', import.meta.url))
/** The certificate a client trusts as its `ca` over `h2`. */
export const CERT = readFileSync(new URL('../_testdata/tls/localhost.crt', import.meta.url))

export interface Served {
  /** Where the server listens: `https://127.0.0.1:<port>` over `h2`, `http://127.0.0.1:<port>` over `h2c`. */
  origin: string
  transport: Transport
  /** `node:http2` connect options for this transport: `{ ca: CERT }` over `h2`, `{}` over `h2c`. */
  connectOptions: SecureClientSessionOptions
  close(): Promise<void>
}

/** Starts `configure(app)` on `node()` over HTTP/2: TLS when `h2`, prior-knowledge cleartext when `h2c`. */
export async function serveHTTP2(
  transport: Transport,
  configure: (app: WebApplication<any, any, any, any>) => unknown,
  options?: { allowHTTP1?: boolean },
): Promise<Served> {
  const app = createWebApplication({ adapter: node() })
    .server(
      () =>
        ({
          ...(ADAPTER === 'bun'
            ? { http2: true, http1: options?.allowHTTP1 === true }
            : { http2: options?.allowHTTP1 === true ? { allowHTTP1: true } : true }),
          https: transport === 'h2' ? { key: KEY, cert: CERT } : undefined,
          listen: { host: '127.0.0.1', port: 0 },
        }) as Settings,
    )
    .shutdown(s => s.shutdownTimeout(1 * Second))
  configure(app)
  await app.run()

  return {
    origin: app.address!.origin,
    transport,
    connectOptions: transport === 'h2' ? { ca: CERT } : {},
    close: () => app.close(),
  }
}

/** Starts `configure(app)` on the same adapter over cleartext HTTP/1.1: the answer an HTTP/2 one is compared with. */
export async function serveHTTP1(
  configure: (app: WebApplication<any, any, any, any>) => unknown,
): Promise<Pick<Served, 'origin' | 'close'>> {
  const app = createWebApplication({ adapter: node() })
    .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
    .shutdown(s => s.shutdownTimeout(1 * Second))
  configure(app)
  await app.run()

  return { origin: app.address!.origin, close: () => app.close() }
}
