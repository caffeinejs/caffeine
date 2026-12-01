import type { RouteDefinition } from '@caffeinejs/http'
import { describe, expect, it } from 'vitest'

import { idempotencyRouteRequirement, kIdempotencyClaimed } from './route_requirement.js'

const route = (options: Record<PropertyKey, unknown>): RouteDefinition => ({ options }) as unknown as RouteDefinition

describe('idempotencyRouteRequirement', () => {
  // Declared and served by nothing: the route would run every retry, the request without a key included.
  it('is unmet by a route that declares idempotency and that no plugin claimed', () => {
    expect(idempotencyRouteRequirement.unmet(route({ idempotency: {} }))).toBe(true)
  })

  it('is met once the plugin claimed the route', () => {
    expect(idempotencyRouteRequirement.unmet(route({ idempotency: {}, [kIdempotencyClaimed]: true }))).toBe(false)
  })

  it('is met by a route that turns idempotency off, or never declared it', () => {
    expect(idempotencyRouteRequirement.unmet(route({ idempotency: false }))).toBe(false)
    expect(idempotencyRouteRequirement.unmet(route({}))).toBe(false)
  })
})
