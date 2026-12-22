import { newNoopLogger } from '@caffeinejs/application/logger'
import { contextKey, type Container } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import type { IContext } from '../../../context.js'
import { type HTTPPlugin, type HTTPSetupContext } from '../../../plugin.js'
import { PluginSlot, type SlotIdentity } from '../../../plugin_slot.js'
import { ErrConfiguration } from '../../error/common.js'
import { findMyWayMatcher } from '../../matcher/find_my_way.js'
import { Router } from './programmatic.js'
import { ScopedPlugins } from './scoped_plugins.js'
import { stateOf } from './state.js'

/** The server every scope belongs to. */
const identity: SlotIdentity = {
  name: undefined,
  basePath: '',
  matcher: findMyWayMatcher,
  address: () => undefined,
  contextKey: contextKey<IContext>('test'),
}

const server = new PluginSlot()
server.forServer(identity)

const context: HTTPSetupContext = {
  container: {} as Container,
  config: {} as never,
  store: {} as never,
  logger: newNoopLogger(),
  hasFeature: () => false,
  server,
}

function hooking(hook: () => void): HTTPPlugin {
  return ({ server }) => {
    server.onRequest(hook)
  }
}

describe('ScopedPlugins', () => {
  it("records a router plugin's hooks under the router, in its place among the router's plugins", async () => {
    const first = (): void => undefined
    const second = (): void => undefined
    const router = new Router('/r').use(hooking(first)).use(hooking(second))
    const plugins = new ScopedPlugins(server, identity)

    await plugins.resolveRouters([router], context)

    const batches = plugins.batchesOf([{ key: stateOf(router)!, path: '/r' }], 0)
    expect(batches.map(batch => batch.request.onRequest)).toEqual([[first], [second]])
  })

  it('has no hooks for a place it never resolved', () => {
    const plugins = new ScopedPlugins(server, identity)

    expect(plugins.batchesOf([{ key: stateOf(new Router('/n'))!, path: '/n' }], 0)).toEqual([])
  })

  // Each place a router is mounted at is one registration: what its plugins add there covers that place alone.
  it('registers a router mounted at two places once per place', async () => {
    const seen: string[] = []
    const shared = new Router('/s').use(({ server: scoped }) => {
      seen.push(scoped.prefix)
    })
    const plugins = new ScopedPlugins(server, identity)

    await plugins.resolveRouters([new Router('/a').mount(shared), new Router('/b').mount(shared)], context)

    expect(seen).toEqual(['/a/s', '/b/s'])
  })

  it('gives the slot of a nested place', async () => {
    const child = new Router('/c')
    const router = new Router('/r').mount(child)
    const plugins = new ScopedPlugins(server, identity)

    await plugins.resolveRouters([router], context)

    const slot = plugins.serverOf([
      { key: stateOf(router)!, path: '/r' },
      { key: stateOf(child)!, path: '/r/c' },
    ])
    expect(slot.prefix).toBe('/r/c')
  })

  it("gives the server's slot for no scope", () => {
    const plugins = new ScopedPlugins(server, identity)

    expect(plugins.serverOf([])).toBe(server)
  })

  it('places a router and the routers nested in it', () => {
    const child = new Router('/c')
    const router = new Router('/r').mount(child)
    const plugins = new ScopedPlugins(server, identity)

    plugins.place([router], [])

    const outer = [{ key: stateOf(router)!, path: '/r' }]
    const inner = [...outer, { key: stateOf(child)!, path: '/r/c' }]
    expect(plugins.serverOf(outer).prefix).toBe('/r')
    expect(plugins.serverOf(inner).prefix).toBe('/r/c')
    expect(plugins.chainOf(plugins.serverOf(inner))).toEqual(inner)
  })

  it('refuses to place a router that uses a plugin', () => {
    const plugins = new ScopedPlugins(server, identity)
    let refused: unknown

    try {
      plugins.place([new Router('/r').use(hooking(() => undefined))], [])
    } catch (err) {
      refused = err
    }

    expect(refused).toBeInstanceOf(ErrConfiguration)
    expect((refused as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })
})
