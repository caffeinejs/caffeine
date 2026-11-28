import { group, run, summary } from 'mitata'

import { clients } from './clients/index.js'
import { concurrency, port, warmupRounds } from './config.js'
import { spawnServer } from './spawn_server.js'
import { concurrentBench, preflight, timedRequest, warmUp } from './utils.js'

const stop = await spawnServer(port)

try {
  for (const client of clients) {
    await preflight(client)
  }

  // A fresh process keeps getting faster for roughly its first 15,000 requests, whichever client sends them. Measured
  // cold, the client that runs first reads several milliseconds slower than its place in the ranking.
  for (const client of clients) {
    await warmUp(concurrency, warmupRounds, timedRequest(client))
  }

  group('POST', () => {
    summary(() => {
      for (const client of clients) {
        concurrentBench(client.name, concurrency, timedRequest(client))
      }
    })
  })

  await run({ throw: true, colors: process.stdout.isTTY === true })
} finally {
  await stop()
}
