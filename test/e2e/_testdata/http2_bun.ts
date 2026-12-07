// Run by `bun <file> <transport>` from test/e2e/http2.e2e.ts: serves the built packages with the Bun adapter, the
// routes of http2_routes.ts and the settings the transport (`h2c`, `h2` or `http1`) says, then prints one line with
// where it listens.

import { createWebApplication } from '@caffeinejs/http'
import { bun } from '@caffeinejs/http-bun'

import { http2Routes, http2Settings } from './http2_routes.js'

const transport = process.argv[2]
if (transport !== 'h2c' && transport !== 'h2' && transport !== 'http1') {
  throw new Error(`Expected a transport of h2c, h2 or http1, got ${String(transport)}`)
}

const app = createWebApplication({ adapter: bun() })
  .server(() => http2Settings(transport))
  .mount(http2Routes())

await app.run({ host: '127.0.0.1', port: 0 })

console.log(JSON.stringify({ origin: app.address!.origin }))
