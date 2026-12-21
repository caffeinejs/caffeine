import type { InferConfig } from '@caffeinejs/application/config'
import { expectTypeOf } from 'vitest'

import { BullMQConfigSchema } from './_spectypes/index.js'
import * as bullmq from './index.js'

/** What the package entry publishes. Only the types check it, so `npm run test:typecheck` is the test. */

// @ts-expect-error — the builder is a type only: `BullMQ()` makes one.
void bullmq.BullMQBuilder

// The schema and the options name the same keys, so a new option cannot miss the configuration.
expectTypeOf<keyof bullmq.BullMQConfig>().toEqualTypeOf<'connection' | 'prefix' | 'workers' | 'drainTimeout'>()
expectTypeOf<keyof InferConfig<typeof BullMQConfigSchema>>().toEqualTypeOf<keyof bullmq.BullMQConfig>()

// The configurers are published beside their decorators.
expectTypeOf<bullmq.QueueProcessorConfigurer>().toBeFunction()
expectTypeOf<bullmq.QueueEventsHandlerConfigurer>().toBeFunction()

// A component's own connection is a type users write.
expectTypeOf<bullmq.ConnectionSettings>().toHaveProperty('connection')
expectTypeOf<bullmq.ConnectionSettings>().toExtend<bullmq.ConnectionFlags>()
