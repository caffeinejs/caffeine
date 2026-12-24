import { expectTypeOf } from 'vitest'

import { Router, type RouteDetail, type RouteGroupDetail } from '../../index.js'

/**
 * A misspelled field would leave a route described, or shown, as nobody asked for: `npm run test:typecheck` is the
 * test.
 */

interface AppConfig {
  store: { name: string }
}

const router = new Router('/r').configType<AppConfig>()
const route = router.get('/')

router.detail({ name: 'Orders', externalDocs: { url: 'https://docs.example', 'x-kind': 'guide' } })
route.detail({ summary: 'List', tags: ['a'], internal: true })

router.detail((detail, { config }) => {
  expectTypeOf(detail).toEqualTypeOf<RouteGroupDetail>()
  expectTypeOf(config.store.name).toEqualTypeOf<string>()
  detail.description = config.store.name
})
route.detail((detail, { config }) => {
  expectTypeOf(detail).toEqualTypeOf<RouteDetail>()
  expectTypeOf(config.store.name).toEqualTypeOf<string>()
  detail.tags = [...(detail.tags ?? []), config.store.name]
})

// @ts-expect-error a detail is an object or a function, not a key and a value
router.detail('http', { internal: true })
// @ts-expect-error an unknown field is refused next to a known one
router.detail({ name: 'Orders', sumary: 'a' })
// @ts-expect-error an unknown field is refused next to a known one
route.detail({ summary: 'a', intenal: true })
// @ts-expect-error a field takes its own type
route.detail({ summary: 1 })

route.detail(detail => {
  detail.summary = 'a'
  // @ts-expect-error an unknown field is refused in a function too
  detail.intenal = true
  // @ts-expect-error a field takes its own type
  detail.internal = 'yes'
  // @ts-expect-error an array is replaced, never changed: every route given it shares it
  detail.tags?.push('b')
  // @ts-expect-error an object is replaced, never changed
  detail.externalDocs!.url = 'https://docs.example'
})
router.detail((detail, { config }) => {
  // @ts-expect-error the configuration has no such key
  detail.description = config.stor
})
new Router('/r').detail((detail, { config }) => {
  // @ts-expect-error the configuration is unknown until `configType` declares it
  detail.description = config.store.name
})

// @ts-expect-error a function writes the detail it is handed: a returned object would be dropped
route.detail(() => ({ summary: 'a' }))
// A function has a `name`, as a router's detail has: it is still not taken for one.
// @ts-expect-error a function writes the detail it is handed: a returned object would be dropped
router.detail(() => ({ name: 'Orders' }))
// @ts-expect-error a function is synchronous: nothing waits on a promise
route.detail(async () => undefined)
// @ts-expect-error a function is synchronous: nothing waits on a promise
router.detail(async () => undefined)
