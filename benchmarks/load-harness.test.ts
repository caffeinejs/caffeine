import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const RUN = resolve(__dirname, '_testdata', 'harness-run.ts')

interface Outcome {
  code: number | null
  stderr: string
  /** How many rounds the harness started, from its `[round n/m]` progress lines. */
  rounds: number
  elapsed: number
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer()
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => done(port))
    })
  })
}

// Runs the harness in its own process, as `make bench:<name>` does: it reads its settings once, at import. The
// caller's `BENCH_*` and `STALL` never reach it, and `CI` is off so it prints a line per round.
async function runHarness(env: Record<string, string>): Promise<Outcome> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BENCH_')))
  const started = performance.now()
  const child = spawn(process.execPath, ['--import=tsx', RUN], {
    env: { ...inherited, HARNESS_PORT: String(await freePort()), STALL: '0', CI: 'false', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
  const code = await new Promise<number | null>(done => child.once('exit', done))
  return {
    code,
    stderr,
    rounds: stdout.match(/^\[round \d+\/\d+\]/gm)?.length ?? 0,
    elapsed: performance.now() - started,
  }
}

void test('a smoke run fails when the measured route never answers, though the server reports ready', async () => {
  const { code, stderr } = await runHarness({ BENCH_SMOKE: '1', STALL: '1' })
  assert.equal(code, 1)
  // A server that crashed fails the run too: only the reason tells the two apart.
  assert.match(stderr, /no 2xx response/)
})

void test('a smoke run takes one round, no warmup and one measured second', async () => {
  const { code, rounds, elapsed } = await runHarness({ BENCH_SMOKE: '1' })
  assert.equal(code, 0)
  assert.equal(rounds, 1)
  // The full defaults would load the server for 15 seconds.
  assert.ok(elapsed < 12_000, `took ${elapsed}ms`)
})

void test('an explicit round count, warmup or duration wins over the smoke defaults', async () => {
  const { code, rounds, elapsed } = await runHarness({
    BENCH_SMOKE: '1',
    BENCH_ROUNDS: '2',
    BENCH_WARMUP: '1',
    BENCH_DURATION: '2',
  })
  assert.equal(code, 0)
  assert.equal(rounds, 2)
  // Two rounds of 1s warmup and 2s measured load.
  assert.ok(elapsed >= 6_000, `took ${elapsed}ms`)
})
