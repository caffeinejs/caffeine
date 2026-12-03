import { Router, type RouteOptions } from '@caffeinejs/http'
import { Second } from '@caffeinejs/std/duration'
import { expectTypeOf } from 'vitest'

import { o11y, telemetry } from './http.js'

expectTypeOf(telemetry({ tracing: false })).toEqualTypeOf<Partial<RouteOptions>>()
expectTypeOf(telemetry(false)).toEqualTypeOf<Partial<RouteOptions>>()

// @ts-expect-error a member is a boolean
telemetry({ tracing: 'no' })
// @ts-expect-error only tracing and metrics are settings
telemetry({ spans: true })

o11y(o => o.durationBuckets([1 * Second]))
// @ts-expect-error a boundary is a duration, not text
o11y(o => o.durationBuckets(['1s']))

// The augmentation types the route option a router's config takes.
new Router('/x').config({ telemetry: { metrics: false } })
