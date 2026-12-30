import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2'

import { $t } from '@caffeinejs/application/schema'
import { type NodeContextPlatform, Router } from '@caffeinejs/http'
import { expectTypeOf } from 'vitest'

import { hijack } from './index.js'

/** What `hijack` takes, the context of any route, and what it hands back. */
new Router('/x')
  .vars<{ tenant: string }>()
  .configType<{ app: { name: string } }>()
  .post('/')
  .schema({ body: $t.Object({ name: $t.String() }) })
  .handler(ctx => {
    expectTypeOf(hijack(ctx)).toEqualTypeOf<NodeContextPlatform>()

    const { incoming, outgoing } = hijack(ctx)
    expectTypeOf(outgoing).toEqualTypeOf<ServerResponse | Http2ServerResponse>()
    expectTypeOf(incoming).toEqualTypeOf<IncomingMessage | Http2ServerRequest>()
  })
