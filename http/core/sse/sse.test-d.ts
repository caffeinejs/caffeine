import type { Duration } from '@caffeinejs/std/duration'
import { expectTypeOf } from 'vitest'

import type { Responder } from '../../response.js'
import { SSE, type SSEOptions } from './sse.js'

declare function events(): AsyncGenerator<{ readonly data: string }>
declare function numericIDs(): AsyncGenerator<{ readonly id: number }>
declare function rows(): AsyncGenerator<{ readonly text: string }>

expectTypeOf(SSE(() => events())).toEqualTypeOf<Responder>()
expectTypeOf(
  SSE(signal => {
    expectTypeOf(signal).toEqualTypeOf<AbortSignal>()
    return events()
  }),
).toEqualTypeOf<Responder>()

// @ts-expect-error -- the source is a function, called with the stream's signal
SSE(events())
// @ts-expect-error -- an event's id is text
SSE(() => numericIDs())
// @ts-expect-error -- a row with no member of an event is not an event
SSE(() => rows())

expectTypeOf<SSEOptions['keepAlive']>().toEqualTypeOf<Duration | undefined>()
