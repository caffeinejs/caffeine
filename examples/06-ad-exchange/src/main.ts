import { ResilienceRegistry } from '@caffeinejs/resilience/aop'
import { instrumentRegistry } from '@caffeinejs/resilience/otel'

import { kConfig } from './app.config.js'
import { createContainer } from './app.container.js'
import { buildApp } from './app.js'
import { rootModule } from './root.gen.mod.js'

// The generated module graph is imported here rather than inside createContainer, so nothing but the entry point
// depends on generated code.
const app = buildApp(createContainer(rootModule))

// No signal handling here: `.shutdown()` installs SIGTERM and SIGINT, drains, closes the server, and disposes the
// container, which closes every DSP client and ends the retries still waiting.
const { address } = await app.run()

// Every DSP's breaker, time limiter, bulkhead and rate limiter as metrics. After the start, once the SDK has registered
// its meter provider, and only with telemetry on: it listens to every call of every breaker.
if (app.container.get(kConfig).telemetry.enabled) {
  instrumentRegistry(app.container.get(ResilienceRegistry))
}

app.log.info(`Ad exchange listening on ${address.origin}`)
