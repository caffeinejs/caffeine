import type { Duration } from '@caffeinejs/std/duration'
import { expectTypeOf } from 'vitest'

import type { Responder } from '../../response.js'
import { SSE, type SSEOptions, type SSEResponder } from './sse.js'

declare function events(): AsyncGenerator<{ readonly data: string }>
declare function numericIDs(): AsyncGenerator<{ readonly id: number }>
declare function rows(): AsyncGenerator<{ readonly text: string }>
declare function orders(): AsyncGenerator<{ readonly event: 'order'; readonly data: number }>
declare function notes(): AsyncGenerator<{ readonly event: 'note'; readonly data: string }>
declare const admin: boolean

expectTypeOf(SSE(() => events())).toEqualTypeOf<SSEResponder<{ readonly data: string }>>()
expectTypeOf(
  SSE(signal => {
    expectTypeOf(signal).toEqualTypeOf<AbortSignal>()
    return events()
  }),
).toEqualTypeOf<SSEResponder<{ readonly data: string }>>()

const named = SSE(async function* () {
  yield { event: 'order', data: { n: 1 } }
  yield { event: 'end', data: 'bye' }
})
expectTypeOf(named).toExtend<Responder>()
expectTypeOf<NonNullable<(typeof named)['__events']>['event']>().toEqualTypeOf<'order' | 'end'>()

// A source may choose between two streams whose events differ.
expectTypeOf(SSE(() => (admin ? orders() : notes()))).toEqualTypeOf<
  SSEResponder<{ readonly event: 'order'; readonly data: number } | { readonly event: 'note'; readonly data: string }>
>()

// @ts-expect-error -- the source is a function, called with the stream's signal
SSE(events())
// @ts-expect-error -- an event's id is text
SSE(() => numericIDs())
// @ts-expect-error -- a row with no member of an event is not an event
SSE(() => rows())

expectTypeOf<SSEOptions['keepAlive']>().toEqualTypeOf<Duration | undefined>()
