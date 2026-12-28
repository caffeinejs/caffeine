import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

const GO_SERVER = join('dist', 'request', 'go-http', 'server')
const RUST_SERVER = join('dist', 'request', 'rust-axum', 'release', 'rust-axum')

interface Outcome {
  code: number | null
  stdout: string
  stderr: string
  built: (path: string) => Promise<boolean>
}

// Each stands in for a compiler: it prints its version, or writes the server where its arguments ask for it, as the
// real one does.
const TOOLCHAINS = {
  go: (exitCode: number): string => `#!/bin/sh
[ "$1" = version ] && echo "go 1.2.3" && exit 0
[ ${exitCode} -eq 0 ] || exit ${exitCode}
[ "$1 $2" = "build -o" ] && : > "$3"
`,
  cargo: (exitCode: number): string => `#!/bin/sh
[ "$1" = --version ] && echo "cargo 1.2.3" && exit 0
[ ${exitCode} -eq 0 ] || exit ${exitCode}
profile=debug
while [ $# -gt 0 ]; do
  case "$1" in
    --release) profile=release ;;
    --target-dir) shift; target="$1" ;;
  esac
  shift
done
out="$target/\${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}$profile"
/bin/mkdir -p "$out" && : > "$out/rust-axum"
`,
}

// Runs a copy of the script in its own directory, where every server has a binary left by an earlier build: the
// script deletes binaries, and must not delete the ones a benchmark is about to run.
async function build(
  t: TestContext,
  {
    exitCodes,
    env = {},
    mode = 0o755,
  }: { exitCodes: { go?: number; cargo?: number }; env?: Record<string, string>; mode?: number },
): Promise<Outcome> {
  const root = await mkdtemp(join(tmpdir(), 'build-native-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const bin = join(root, 'bin')
  for (const dir of ['bin', 'request/go-http', 'request/rust-axum', dirname(GO_SERVER), dirname(RUST_SERVER)]) {
    await mkdir(join(root, dir), { recursive: true })
  }
  await writeFile(join(root, 'package.json'), '{ "type": "module" }')
  for (const file of ['build-native.ts', 'native.ts']) {
    await copyFile(resolve(__dirname, file), join(root, 'request', file))
  }
  for (const [name, server] of [
    ['go', GO_SERVER],
    ['cargo', RUST_SERVER],
  ] as const) {
    await writeFile(join(root, server), 'an earlier build')
    const exitCode = exitCodes[name]
    if (exitCode !== undefined) {
      await writeFile(join(bin, name), TOOLCHAINS[name](exitCode), { mode })
    }
  }

  const child = spawn(process.execPath, ['--import=tsx', join(root, 'request', 'build-native.ts')], {
    cwd: resolve(__dirname, '..'),
    env: { ...process.env, PATH: bin, CI: 'false', CARGO_BUILD_TARGET: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
  const code = await new Promise<number | null>(done => child.once('close', done))

  return {
    code,
    stdout,
    stderr,
    built: path =>
      access(join(root, path)).then(
        () => true,
        () => false,
      ),
  }
}

void test('both servers are built, and the version of each toolchain is printed with the results', async t => {
  const { code, stdout, built } = await build(t, { exitCodes: { go: 0, cargo: 0 } })
  assert.equal(code, 0)
  assert.match(stdout, /^go 1\.2\.3$/m)
  assert.match(stdout, /^cargo 1\.2\.3$/m)
  assert.equal(await built(GO_SERVER), true)
  assert.equal(await built(RUST_SERVER), true)
})

void test('without a toolchain its server is skipped, leaves no old binary to measure, and the other is built', async t => {
  const { code, stdout, built } = await build(t, { exitCodes: { cargo: 0 } })
  assert.equal(code, 0)
  assert.match(stdout, /go \(net\/http\)/)
  assert.equal(await built(GO_SERVER), false)
  assert.equal(await built(RUST_SERVER), true)
})

void test('on CI a missing toolchain fails the build, so a server cannot disappear from the results', async t => {
  const { code, stderr } = await build(t, { exitCodes: { go: 0 }, env: { CI: 'true' } })
  assert.equal(code, 1)
  // Any crash exits 1 too: only the reason tells them apart.
  assert.match(stderr, /"cargo"/)
})

void test('a server that does not compile fails the build and leaves no old binary to measure', async t => {
  const { code, stderr, built } = await build(t, { exitCodes: { go: 2, cargo: 0 } })
  assert.equal(code, 1)
  assert.match(stderr, /"go"/)
  assert.equal(await built(GO_SERVER), false)
})

void test('a server built somewhere else fails the build, rather than being skipped for a missing toolchain', async t => {
  const { code, stderr } = await build(t, {
    exitCodes: { go: 0, cargo: 0 },
    env: { CARGO_BUILD_TARGET: 'other-target' },
  })
  assert.equal(code, 1)
  assert.match(stderr, /"rust \(axum\)"/)
})

void test('a toolchain that cannot be started fails the build with the reason', async t => {
  const { code, stderr } = await build(t, { exitCodes: { go: 0, cargo: 0 }, mode: 0o644 })
  assert.equal(code, 1)
  assert.match(stderr, /EACCES/)
})
