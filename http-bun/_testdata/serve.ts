// Run by `bun` from bun.test.ts for the tests that need the process to exit on SIGTERM: serves the built package with
// the Bun adapter, as the `.server(...)` settings from argv say, and prints one line with where it listens.
import { createWebApplication, Router } from '@caffeinejs/http'

import { bun } from '../dist/index.js'

const settings = JSON.parse(process.argv[2] ?? '{}') as Record<string, unknown>

const app = createWebApplication({ adapter: bun() })
  .server(() => settings)
  .shutdown(s => s.signals(['SIGTERM']))

app.mount(
  new Router('/who').get('/').handler(() => ({ who: true })),
  // Answers once the process is told to stop: a request in flight when the shutdown starts.
  new Router('/hold').get('/').handler(async () => {
    console.log(JSON.stringify({ held: true }))
    await new Promise(resolve => process.once('SIGTERM', resolve))
    return { drained: true }
  }),
)

await app.run()

console.log(JSON.stringify({ origin: app.address!.origin }))
