import { Router, type RouteOptions } from '@caffeinejs/http'
import { expectTypeOf } from 'vitest'

import { telemetry } from './http.js'

expectTypeOf(telemetry({ tracing: false })).toEqualTypeOf<Partial<RouteOptions>>()
expectTypeOf(telemetry(false)).toEqualTypeOf<Partial<RouteOptions>>()

// @ts-expect-error a member is a boolean
telemetry({ tracing: 'no' })
// @ts-expect-error only tracing and metrics are settings
telemetry({ spans: true })

// The augmentation types the route option a router's config takes.
new Router('/x').config({ telemetry: { metrics: false } })
