import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runLoadBenchmark } from '../load-harness.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

await runLoadBenchmark({
  servers: [
    {
      name: 'harness-server',
      port: parseInt(process.env.HARNESS_PORT!, 10),
      args: ['--import=tsx', resolve(__dirname, 'harness-server.ts')],
      env: { STALL: process.env.STALL ?? '0' },
    },
  ],
  readyPath: '/health',
  request: { path: '/work', method: 'POST' },
})
