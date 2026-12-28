import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runLoadBenchmark, type ServerConfig } from '../load-harness.js'
import { nativeServers } from './native.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

const built = (dir: string, file: string): Pick<ServerConfig, 'args' | 'builtPath'> => {
  const path = resolve(__dirname, '..', 'dist', 'request', dir, file)
  return { args: [path], builtPath: path }
}

const servers: ServerConfig[] = [
  { name: 'fastify', port: 3020, ...built('fastify', 'fastify.js') },
  { name: 'fastify (AsyncLocalStorage)', port: 3036, ...built('fastify-request-context', 'fastify.js') },
  { name: 'hono', port: 3021, ...built('hono', 'hono.js') },
  { name: 'hono (AsyncLocalStorage)', port: 3037, ...built('hono-async-local-storage', 'hono.js') },
  { name: 'nestjs (fastify)', port: 3022, ...built('nestjs', 'nestjs.js') },
  { name: 'nestjs (express)', port: 3028, ...built('nestjs-express', 'nestjs.js') },
  { name: 'nestjs (node)', port: 3019, ...built('nestjs-node', 'nestjs.js') },
  { name: 'nestjs (fastify, request scoped)', port: 3029, ...built('nestjs-request-scope', 'nestjs.js') },
  { name: 'nestjs (fastify, resilience)', port: 3034, ...built('nestjs-resilience', 'nestjs.js') },
  { name: 'nestjs (node, observe)', port: 3035, ...built('nestjs-observe', 'nestjs.js') },
  { name: 'express', port: 3027, ...built('express', 'express.js') },
  { name: 'express (AsyncLocalStorage)', port: 3038, ...built('express-async-local-storage', 'express.js') },
  { name: 'caffeine', port: 3023, ...built('caffeine', 'caffeine.js') },
  { name: 'caffeine (router)', port: 3026, ...built('caffeine-router', 'caffeine.js') },
  { name: 'elysia', port: 3024, ...built('elysia', 'elysia.js') },
  { name: 'elysia (AsyncLocalStorage)', port: 3039, ...built('elysia-async-local-storage', 'elysia.js') },
  ...nativeServers,
]

await runLoadBenchmark({
  servers,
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
  versions: [
    'fastify',
    '@fastify/request-context',
    'hono',
    '@nestjs/core',
    '@nestjs/platform-node',
    'express',
    'elysia',
    '@caffeinejs/http',
    '@nestjs/resilience',
    '@nestjs/observe',
  ],
})
