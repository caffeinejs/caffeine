import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { access } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { nativeServers } from './native.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

interface ServerConfig {
  name: string
  cmd: string
  args: string[]
  port: number
  requiresBuild?: boolean
  /** The program that builds the server, for one that `bench:request:native:compile` builds rather than `build`. */
  toolchain?: string
  env?: Record<string, string>
  /** The statuses that differ from 400 for a request that does not match the schema, by the part that is wrong. */
  refusals?: Partial<Record<'params' | 'query' | 'body' | 'contentType', number>>
}

const servers: ServerConfig[] = [
  {
    name: 'fastify',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'fastify', 'fastify.js')],
    port: 3020,
    requiresBuild: true,
  },
  {
    name: 'fastify (AsyncLocalStorage)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'fastify-request-context', 'fastify.js')],
    port: 3036,
    requiresBuild: true,
  },
  {
    name: 'hono',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'hono', 'hono.js')],
    port: 3021,
    requiresBuild: true,
  },
  {
    name: 'hono (AsyncLocalStorage)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'hono-async-local-storage', 'hono.js')],
    port: 3037,
    requiresBuild: true,
  },
  {
    name: 'nestjs (fastify)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'nestjs', 'nestjs.js')],
    port: 3022,
    requiresBuild: true,
  },
  {
    name: 'nestjs (express)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'nestjs-express', 'nestjs.js')],
    port: 3028,
    requiresBuild: true,
  },
  {
    name: 'nestjs (node)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'nestjs-node', 'nestjs.js')],
    port: 3019,
    requiresBuild: true,
  },
  {
    name: 'nestjs (fastify, request scoped)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'nestjs-request-scope', 'nestjs.js')],
    port: 3029,
    requiresBuild: true,
  },
  {
    name: 'nestjs (fastify, resilience)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'nestjs-resilience', 'nestjs.js')],
    port: 3034,
    requiresBuild: true,
  },
  {
    name: 'nestjs (node, observe)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'nestjs-observe', 'nestjs.js')],
    port: 3035,
    requiresBuild: true,
  },
  {
    name: 'express',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'express', 'express.js')],
    port: 3027,
    requiresBuild: true,
  },
  {
    name: 'express (AsyncLocalStorage)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'express-async-local-storage', 'express.js')],
    port: 3038,
    requiresBuild: true,
  },
  {
    name: 'caffeine',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'caffeine', 'caffeine.js')],
    port: 3023,
    requiresBuild: true,
    refusals: { body: 422, contentType: 422 },
  },
  {
    name: 'caffeine (router)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'caffeine-router', 'caffeine.js')],
    port: 3026,
    requiresBuild: true,
    refusals: { body: 422, contentType: 422 },
  },
  {
    name: 'elysia',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'elysia', 'elysia.js')],
    port: 3024,
    requiresBuild: true,
    refusals: { params: 422, query: 422, body: 422, contentType: 422 },
  },
  {
    name: 'elysia (AsyncLocalStorage)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'elysia-async-local-storage', 'elysia.js')],
    port: 3039,
    requiresBuild: true,
    refusals: { params: 422, query: 422, body: 422, contentType: 422 },
  },
  ...nativeServers.map(server => ({
    ...server,
    requiresBuild: true,
    refusals: server.name === 'rust (axum)' ? { body: 422, contentType: 415 } : undefined,
  })),
]

const URL_PATH = '/api/test/hello/42/true?text=world&num=7&bool=false'
const REQ_BODY = JSON.stringify({ text: 'test', num: 99, bool: true })
const REQ_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  'x-api-key': 'benchmark',
  // Unlike the path's values, so that an answer echoing the path instead of the headers is caught.
  text: 'header',
  num: '13',
  bool: 'false',
}

const EXPECTED_PARAMS = { text: 'hello', num: 42, bool: true }
const EXPECTED_QUERY = { text: 'world', num: 7, bool: false }
const EXPECTED_BODY = { text: 'test', num: 99, bool: true }

interface Refusal {
  name: string
  part: keyof NonNullable<ServerConfig['refusals']>
  path?: string
  body?: string
  headers?: Record<string, string>
}

// Each is the valid request with one change.
const REFUSALS: Refusal[] = [
  { name: '`num` in the path is `nope`', part: 'params', path: URL_PATH.replace('/42/', '/nope/') },
  { name: '`bool` in the path is `nope`', part: 'params', path: URL_PATH.replace('/true?', '/nope?') },
  { name: '`num` in the query is `nope`', part: 'query', path: URL_PATH.replace('num=7', 'num=nope') },
  { name: '`bool` in the query is `nope`', part: 'query', path: URL_PATH.replace('bool=false', 'bool=nope') },
  { name: '`bool` missing from the query', part: 'query', path: URL_PATH.replace('&bool=false', '') },
  { name: '`bool` in the body is `nope`', part: 'body', body: JSON.stringify({ text: 'test', num: 99, bool: 'nope' }) },
  { name: '`bool` missing from the body', part: 'body', body: JSON.stringify({ text: 'test', num: 99 }) },
  { name: 'body sent as `text/plain`', part: 'contentType', headers: { 'content-type': 'text/plain' } },
]

async function waitForReady(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) {
        return
      }
    } catch {
      // not ready
    }
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error(`Server not ready within ${timeoutMs}ms: ${url}`)
}

function killProcess(child: ChildProcess): Promise<void> {
  return new Promise(resolve => {
    child.kill('SIGTERM')
    const forceKill = setTimeout(() => child.kill('SIGKILL'), 2000)
    child.once('exit', () => {
      clearTimeout(forceKill)
      resolve()
    })
  })
}

for (const server of servers) {
  void test(server.name, async t => {
    if (server.requiresBuild) {
      try {
        await access(server.args[0] ?? server.cmd)
      } catch {
        const script = server.toolchain ? 'bench:request:native:compile' : 'build'
        t.skip(`Build not found — run: npm run ${script} -w @caffeinejs/benchmarks`)
        return
      }
    }

    const child = spawn(server.cmd, server.args, {
      env: { ...process.env, ...server.env, PORT: String(server.port) },
      stdio: 'ignore',
    })

    const errors: string[] = []
    child.on('error', err => errors.push(err.message))

    try {
      await waitForReady(`http://127.0.0.1:${server.port}/health`)

      if (errors.length > 0) {
        throw new Error(`Server process errors: ${errors.join(', ')}`)
      }

      const url = `http://127.0.0.1:${server.port}${URL_PATH}`

      await t.test('GET /health returns ok', async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/health`)
        assert.equal(res.status, 200)
        const body = (await res.json()) as Record<string, unknown>
        assert.deepEqual(body, { ok: true })
        assert.ok(res.headers.get('x-request-id'), 'x-request-id missing')
      })

      await t.test('POST without api key returns 401', async () => {
        const res = await fetch(url, {
          method: 'POST',
          body: REQ_BODY,
          headers: { 'content-type': 'application/json' },
        })
        assert.equal(res.status, 401)
      })

      await t.test('POST with a wrong api key returns 401', async () => {
        const res = await fetch(url, {
          method: 'POST',
          body: REQ_BODY,
          headers: { ...REQ_HEADERS, 'x-api-key': 'wrong' },
        })
        assert.equal(res.status, 401)
      })

      await t.test('POST with valid request returns expected body', async () => {
        const res = await fetch(url, {
          method: 'POST',
          body: REQ_BODY,
          headers: REQ_HEADERS,
        })

        assert.equal(res.status, 200)

        const body = (await res.json()) as {
          params: typeof EXPECTED_PARAMS
          query: typeof EXPECTED_QUERY
          body: typeof EXPECTED_BODY
          // big: unknown[]
        }

        assert.deepEqual(body.params, EXPECTED_PARAMS, 'params mismatch')
        assert.deepEqual(body.query, EXPECTED_QUERY, 'query mismatch')
        assert.deepEqual(body.body, EXPECTED_BODY, 'body mismatch')
        // The benchmark times a fixture that echoes these headers and stamps a request id: one that skipped them
        // would do less work than its row claims.
        assert.equal(res.headers.get('text'), REQ_HEADERS.text, 'text header not echoed')
        assert.equal(res.headers.get('num'), REQ_HEADERS.num, 'num header not echoed')
        assert.equal(res.headers.get('bool'), REQ_HEADERS.bool, 'bool header not echoed')
        assert.ok(res.headers.get('x-request-id'), 'x-request-id missing')
        // assert.ok(Array.isArray(body.big) && body.big.length === 200, 'big array wrong')
      })

      await t.test('a request that does not match the schema is refused', async () => {
        const statuses: Record<string, number> = {}
        const expected: Record<string, number> = {}
        for (const refusal of REFUSALS) {
          const res = await fetch(`http://127.0.0.1:${server.port}${refusal.path ?? URL_PATH}`, {
            method: 'POST',
            body: refusal.body ?? REQ_BODY,
            headers: { ...REQ_HEADERS, ...refusal.headers },
          })
          await res.arrayBuffer()
          statuses[refusal.name] = res.status
          expected[refusal.name] = server.refusals?.[refusal.part] ?? 400
        }

        assert.deepEqual(statuses, expected)
      })

      if (server.toolchain) {
        await t.test('a request without the api key is refused before it is validated', async () => {
          const statuses: Record<string, number> = {}
          for (const refusal of REFUSALS) {
            const { 'x-api-key': _key, ...withoutKey } = { ...REQ_HEADERS, ...refusal.headers }
            const res = await fetch(`http://127.0.0.1:${server.port}${refusal.path ?? URL_PATH}`, {
              method: 'POST',
              body: refusal.body ?? REQ_BODY,
              headers: withoutKey,
            })
            await res.arrayBuffer()
            statuses[refusal.name] = res.status
          }

          assert.deepEqual(statuses, Object.fromEntries(REFUSALS.map(({ name }) => [name, 401])))
        })
      }

      await t.test('overlapping requests get their own request id', async () => {
        const post = () => fetch(url, { method: 'POST', body: REQ_BODY, headers: REQ_HEADERS })
        const ids = (await Promise.all([post(), post()])).map(res => res.headers.get('x-request-id'))

        assert.ok(ids[0], 'x-request-id missing')
        assert.ok(ids[1], 'x-request-id missing')
        assert.notEqual(ids[0], ids[1])
      })
    } finally {
      await killProcess(child)
      await new Promise(r => setTimeout(r, 300))
    }
  })
}
