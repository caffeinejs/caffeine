import pino from 'pino'
import { expectTypeOf } from 'vitest'

import type { EmitLevel, Logger } from './logger.js'

// A Pino logger is a Logger as it is, one with levels of its own included.
expectTypeOf(pino()).toExtend<Logger>()
expectTypeOf(pino({ customLevels: { audit: 35 } })).toExtend<Logger>()

// An implementation that names its levels is still a Logger.
expectTypeOf<Logger<EmitLevel>>().toExtend<Logger>()

// A child may define levels of its own, as Pino's may.
expectTypeOf<Logger['child']>().toBeCallableWith({}, { customLevels: { audit: 35 } })

expectTypeOf(console).not.toExtend<Logger>()
