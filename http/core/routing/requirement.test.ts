import { CaffeineIoC, token } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { RouteDefinition } from '../lifecycle/route_definition.js'
import { Router } from './programmatic/programmatic.js'
import { kRouteRequirements, type RouteRequirement } from './requirement.js'

let app: WebApplication<any, any, any> | undefined

afterEach(async () => {
  await app?.close().catch(() => undefined)
  app = undefined
})

function requirement(declares: string, unmet: (route: RouteDefinition) => boolean): RouteRequirement {
  return { declares, plugin: `${declares}()`, unmet, solutions: [`Register ${declares}() on the application`] }
}

async function startupError(
  requirements: readonly RouteRequirement[],
  extraPosts: readonly string[] = [],
): Promise<Error | undefined> {
  const container = new CaffeineIoC({ decorators: false })
  requirements.forEach((r, i) => {
    container.bind(token<RouteRequirement>(Symbol(`requirement ${i}`)), t => t.toValue(r).names(kRouteRequirements))
  })
  const router = new Router('')
  router.post('/x').handler(() => 'x')
  router.get('/y').handler(() => 'y')
  for (const path of extraPosts) {
    router.post(path).handler(() => path)
  }
  const a = createWebApplication({ container }).mount(router)
  app = a
  return a.bootstrap().then(
    () => undefined,
    (error: unknown) => error as Error,
  )
}

describe('route requirements', () => {
  // A feature that serves a declaration only through a plugin cannot otherwise tell the route went unserved.
  it('refuses to start when a bound requirement finds a route nothing serves, naming the route', async () => {
    const error = await startupError([requirement('payments', route => route.url === '/x')])

    expect((error as { code?: string } | undefined)?.code).toBe('ERR_ROUTE_REQUIREMENT_UNMET')
    expect(error!.message.split('\n')[0]).toBe(
      'Cannot start application: route "POST /x" declares payments and no payments() plugin covers it',
    )
    expect(error!.message).toContain('Register payments() on the application')
  })

  it('starts with no requirement bound', async () => {
    expect(await startupError([])).toBe(undefined)
  })

  // Every feature binds its own: the second must be checked too, not shadowed by the first.
  it('checks every requirement bound under the shared name', async () => {
    const error = await startupError([requirement('a', () => false), requirement('b', route => route.url === '/y')])

    expect(error!.message.split('\n')[0]).toBe(
      'Cannot start application: route "GET|HEAD /y" declares b and no b() plugin covers it',
    )
  })

  it('names every unmet route in one message', async () => {
    const error = await startupError([requirement('c', () => true)])

    expect(error!.message.split('\n')[0]).toBe(
      'Cannot start application: routes "POST /x", "GET|HEAD /y" declare c and no c() plugin covers them',
    )
  })

  it('names the first five unmet routes and counts the rest, so the first line stays short', async () => {
    const error = await startupError([requirement('d', () => true)], ['/a', '/b', '/c', '/e'])

    expect(error!.message.split('\n')[0]).toBe(
      'Cannot start application: routes "POST /x", "GET|HEAD /y", "POST /a", "POST /b", "POST /c" and 1 more ' +
        'declare d and no d() plugin covers them',
    )
  })
})
