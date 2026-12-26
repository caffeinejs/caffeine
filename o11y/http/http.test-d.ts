import { Controller, Get, Router } from '@caffeinejs/http'
import { Second } from '@caffeinejs/std/duration'

import { o11y, RouteTelemetry } from './http.js'

o11y(o => o.durationBuckets([1 * Second]))
// @ts-expect-error a boundary is a duration, not text
o11y(o => o.durationBuckets(['1s']))

// The augmentation types the route option a router's config takes.
new Router('/x').config({ telemetry: { metrics: false } })
new Router('/x').config({ telemetry: false })
new Router('/x').config({ telemetry: { hooks: false } })
// @ts-expect-error a member is a boolean
new Router('/x').config({ telemetry: { tracing: 'no' } })
// @ts-expect-error a member is a boolean
new Router('/x').config({ telemetry: { hooks: 'no' } })
// @ts-expect-error only tracing, metrics and hooks are settings
new Router('/x').config({ telemetry: { spans: true } })

@RouteTelemetry({ tracing: false })
@Controller('/decorated')
class Decorated {
  @RouteTelemetry(false)
  @Get('/')
  get(): string {
    return 'x'
  }
}
void Decorated

// @ts-expect-error a member is a boolean
RouteTelemetry({ tracing: 'no' })
// @ts-expect-error only tracing, metrics and hooks are settings
RouteTelemetry({ spans: true })
// @ts-expect-error the settings are required
RouteTelemetry()
