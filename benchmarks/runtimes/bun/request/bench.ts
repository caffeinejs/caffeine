import { execSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runLoadBenchmark, type ServerConfig } from '../../../load-harness.js'
import { nativeServers } from '../../../request/native.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const benchmarksRoot = resolve(__dirname, '../../..')

const built = (...segments: string[]): Pick<ServerConfig, 'args' | 'builtPath'> => {
  const path = resolve(benchmarksRoot, 'dist', ...segments)
  return { args: [path], builtPath: path }
}

const servers: ServerConfig[] = [
  { name: 'fastify', cmd: 'bun', port: 3020, args: [resolve(benchmarksRoot, 'request', 'fastify', 'fastify.ts')] },
  {
    name: 'fastify (AsyncLocalStorage)',
    cmd: 'bun',
    port: 3036,
    args: [resolve(benchmarksRoot, 'request', 'fastify-request-context', 'fastify.ts')],
  },
  { name: 'hono', cmd: 'bun', port: 3021, args: [resolve(__dirname, 'hono', 'hono.ts')] },
  {
    name: 'hono (AsyncLocalStorage)',
    cmd: 'bun',
    port: 3037,
    args: [resolve(__dirname, 'hono-async-local-storage', 'hono.ts')],
  },
  { name: 'nestjs', cmd: 'bun', port: 3022, ...built('request', 'nestjs', 'nestjs.js') },
  {
    name: 'nestjs (request scoped)',
    cmd: 'bun',
    port: 3029,
    ...built('request', 'nestjs-request-scope', 'nestjs.js'),
  },
  { name: 'caffeine', cmd: 'bun', port: 3023, ...built('runtimes', 'bun', 'request', 'caffeine', 'caffeine.js') },
  { name: 'elysia', cmd: 'bun', port: 3024, args: [resolve(__dirname, 'elysia', 'elysia.ts')] },
  {
    name: 'elysia (AsyncLocalStorage)',
    cmd: 'bun',
    port: 3039,
    args: [resolve(__dirname, 'elysia-async-local-storage', 'elysia.ts')],
  },
  ...nativeServers,
]

try {
  execSync('bun --version', { stdio: 'ignore' })
} catch {
  throw new Error('Bun is not available on PATH — install from https://bun.sh')
}

await runLoadBenchmark({
  servers,
  runtime: 'bun',
  readyPath: '/health',
  request: {
    path: '/api/test/hello/42/true?text=world&num=7&bool=false',
    method: 'POST',
    body: JSON.stringify({ text: 'test', num: 99, bool: true }),
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'benchmark',
      text: 'hello',
      num: '42',
      bool: 'true',
    },
  },
  versions: ['fastify', '@fastify/request-context', 'hono', '@nestjs/core', 'elysia', '@caffeinejs/http'],
})
