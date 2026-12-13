import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { access } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

interface ServerConfig {
  name: string
  cmd: string
  args: string[]
  port: number
  requiresBuild?: boolean
  env?: Record<string, string>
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
  },
  {
    name: 'caffeine (router)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'caffeine-router', 'caffeine.js')],
    port: 3026,
    requiresBuild: true,
  },
  {
    name: 'elysia',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'elysia', 'elysia.js')],
    port: 3024,
    requiresBuild: true,
  },
  {
    name: 'elysia (AsyncLocalStorage)',
    cmd: 'node',
    args: [resolve(__dirname, '..', 'dist', 'request', 'elysia-async-local-storage', 'elysia.js')],
    port: 3039,
    requiresBuild: true,
  },
]

const URL_PATH = '/api/test/hello/42/true?text=world&num=7&bool=false'
const REQ_BODY = JSON.stringify({ text: 'test', num: 99, bool: true })
const REQ_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  'x-api-key': 'benchmark',
  text: 'hello',
  num: '42',
  bool: 'true',
}

const EXPECTED_PARAMS = { text: 'hello', num: 42, bool: true }
const EXPECTED_QUERY = { text: 'world', num: 7, bool: false }
const EXPECTED_BODY = { text: 'test', num: 99, bool: true }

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
        await access(server.args[0])
      } catch {
        t.skip(`Build not found — run: npm run build -w @caffeinejs/benchmarks`)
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
