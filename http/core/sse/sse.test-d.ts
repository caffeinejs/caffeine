import type { Duration } from '@caffeinejs/std/duration'
import { expectTypeOf } from 'vitest'

import type { IContext } from '../../context.js'
import type { Responder } from '../../response.js'
import { SSEChannel } from './channel.js'
import { lastEventID, SSE, type SSEFrame, type SSEOptions, type SSESource } from './sse.js'

declare const ctx: IContext
declare const signal: AbortSignal
declare const bytes: Uint8Array
declare function events(): AsyncGenerator<{ readonly data: string }>
declare function numericIDs(): AsyncGenerator<{ readonly id: number }>
declare function rows(): AsyncGenerator<{ readonly text: string }>

const channel = new SSEChannel()

expectTypeOf(SSE(events())).toEqualTypeOf<Responder>()
expectTypeOf(SSE(() => events())).toEqualTypeOf<Responder>()

// @ts-expect-error -- an event's id is text
SSE(numericIDs())
// @ts-expect-error -- a row with no member of an event is not an event
SSE(rows())

// @ts-expect-error -- only the channel makes a frame: text is not one
const _textFrame: SSEFrame = 'data: x\n\n'
// @ts-expect-error -- only the channel makes a frame: bytes are not one
const _bytesFrame: SSEFrame = bytes

// @ts-expect-error -- a subscription takes the signal that releases it
channel.subscribe()

expectTypeOf<SSEOptions['keepAlive']>().toEqualTypeOf<Duration | undefined>()
expectTypeOf(lastEventID(ctx)).toEqualTypeOf<string | undefined>()
expectTypeOf(channel.subscribe(signal)).toExtend<SSESource>()
expectTypeOf<SSEFrame['id']>().toEqualTypeOf<string | undefined>()
expectTypeOf(channel.publish('x')).toEqualTypeOf<number>()
