import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runLoadBenchmark } from '../load-harness.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

const server = {
  port: parseInt(process.env.HARNESS_PORT!, 10),
  args: ['--import=tsx', resolve(__dirname, 'harness-server.ts')],
  env: { STALL: process.env.STALL ?? '0' },
}

await runLoadBenchmark({
  servers: [
    { name: 'harness-server', ...server },
    ...(process.env.HARNESS_SECOND === '1' ? [{ name: 'harness-server (second, with a comma)', ...server }] : []),
  ],
  readyPath: '/health',
  request: { path: '/work', method: 'POST' },
})
