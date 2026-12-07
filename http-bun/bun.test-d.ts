import { createWebApplication, type WebApplication, type WebRunInfo } from '@caffeinejs/http'
import { expectTypeOf } from 'vitest'

import { bun } from './bun.js'
import type { BunServer } from './runtime.js'
import type { BunListen } from './settings.js'

/** What an application under `bun()` types its server, `run()` and settings as. */
const app = createWebApplication({ adapter: bun() })

expectTypeOf(app.instance).toEqualTypeOf<BunServer | undefined>()
expectTypeOf<Parameters<typeof app.run>[0]>().toEqualTypeOf<BunListen | undefined>()
expectTypeOf(app.run({ port: 0 })).resolves.toEqualTypeOf<WebRunInfo>()
expectTypeOf(app.listeners.get('x')!.instance).toEqualTypeOf<BunServer | undefined>()

app.server(() => ({ listen: { host: '127.0.0.1', port: 0 }, https: { key: '', cert: '' }, trustProxy: 'loopback' }))

app.serverCallback((_, server) => {
  expectTypeOf(server).toEqualTypeOf<BunServer>()
})

app.server(() => ({ http2: true, http1: false }))

// @ts-expect-error http2 takes Bun's boolean, not node:http2 options
app.server(() => ({ http2: { allowHTTP1: true } }))

// @ts-expect-error Bun listens with node:net's names: `host`, never `hostname`.
app.server(() => ({ listen: { hostname: '127.0.0.1' } }))

// @ts-expect-error The Bun listener owns its background work.
app.server(() => ({ fetchWaitUntil: () => undefined }))

// A bare WebApplication takes an application under bun().
const anyApp: WebApplication = app
void anyApp
