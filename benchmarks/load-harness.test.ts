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
  stdout: string
  stderr: string
  /** How many rounds the harness started, from its `[round n/m]` progress lines. */
  rounds: number
  /** The server each of those lines names, in order. */
  servers: string[]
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
  const servers = [...stdout.matchAll(/^\[round \d+\/\d+\] (.+)\.\.\.$/gm)].map(line => line[1]!)
  return {
    code,
    stdout,
    stderr,
    rounds: servers.length,
    servers,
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

void test('BENCH_SERVERS runs only the servers it names, and a name may hold a comma', async () => {
  const { code, servers } = await runHarness({
    BENCH_SMOKE: '1',
    HARNESS_SECOND: '1',
    BENCH_SERVERS: ' harness-server (second, with a comma) ;',
  })
  assert.equal(code, 0)
  assert.deepEqual(servers, ['harness-server (second, with a comma)'])
})

void test('BENCH_SERVERS runs every server it names, so they can be compared in one run', async () => {
  const { code, servers } = await runHarness({
    BENCH_SMOKE: '1',
    HARNESS_SECOND: '1',
    BENCH_SERVERS: 'harness-server; harness-server (second, with a comma)',
  })
  assert.equal(code, 0)
  assert.deepEqual(servers, ['harness-server', 'harness-server (second, with a comma)'])
})

void test('an empty BENCH_SERVERS runs every server, as CI sends it when the input is left blank', async () => {
  const { code, servers } = await runHarness({ BENCH_SMOKE: '1', HARNESS_SECOND: '1', BENCH_SERVERS: '' })
  assert.equal(code, 0)
  assert.deepEqual(servers, ['harness-server', 'harness-server (second, with a comma)'])
})

void test('a BENCH_SERVERS name the benchmark does not have fails the run before any server starts', async () => {
  const { code, servers, stderr } = await runHarness({
    BENCH_SMOKE: '1',
    BENCH_SERVERS: 'harness-server; missing-server',
  })
  assert.equal(code, 1)
  assert.deepEqual(servers, [])
  // Any crash before the first round exits 1 too: only the reason tells them apart.
  assert.match(stderr, /"missing-server"/)
})

void test('a server whose toolchain is missing is skipped and reported, and the others still run', async () => {
  const { code, servers, stdout } = await runHarness({ BENCH_SMOKE: '1', HARNESS_UNBUILT: '1' })
  assert.equal(code, 0)
  assert.deepEqual(servers, ['harness-server'])
  assert.match(stdout, /^Skipped: harness-server \(unbuilt\)/m)
})

void test('a run whose every server is skipped fails', async () => {
  const { code, servers, stderr } = await runHarness({
    BENCH_SMOKE: '1',
    HARNESS_UNBUILT: '1',
    BENCH_SERVERS: 'harness-server (unbuilt)',
  })
  assert.equal(code, 1)
  assert.deepEqual(servers, [])
  assert.match(stderr, /"missing-toolchain"/)
})

void test('a fixture `build` should have compiled fails the run before any server starts, rather than being skipped', async () => {
  const { code, servers, stderr } = await runHarness({ BENCH_SMOKE: '1', HARNESS_UNBUILT_FIXTURE: '1' })
  assert.equal(code, 1)
  assert.deepEqual(servers, [])
  assert.match(stderr, /not-built/)
})
