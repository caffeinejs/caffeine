import { afterEach, expect, it } from 'vitest'

import { type WebApplication, createWebApplication } from './application.js'
import { type ActionResult, Controller, Get, type HTTPPlugin, Router, Use } from './index.js'
import { adapter } from './platform/adapter.testkit.js'

/**
 * Start-up runs each listener's callback first, since it describes a server, then each server's plugins: its own, its
 * routers', then its controllers'.
 *
 * Isolated: a `@Controller` registers into the process-wide registry, so every application in this file serves it.
 */

const order: string[] = []

/** A plugin that does nothing but record that it registered. */
function recording(name: string): HTTPPlugin {
  return {
    register(): void {
      order.push(name)
    },
  }
}

@Use(recording('controller plugin'))
@Controller('/jobs')
class JobsController {
  @Get('/')
  list(): ActionResult {
    return []
  }
}

void [JobsController]

let app: WebApplication | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

it("runs a listener's callback before any plugin, then a server's routers' plugins before its controllers'", async () => {
  app = createWebApplication({ adapter: adapter() })
    .listener('admin', () => void order.push('listener callback'))
    .mount(new Router('/api').use(recording('router plugin')).get('/', () => 'api')) as WebApplication

  await app.bootstrap()

  expect(order).toEqual(['listener callback', 'router plugin', 'controller plugin'])
})
