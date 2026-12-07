import { execFile, spawnSync, type ExecFileException } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { testTLSCertificate } from '@caffeinejs/testing/tls'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { http2Routes, http2Settings, type Transport } from './_testdata/http2_routes.js'
import { startApp, type RunningApp } from './internal/app.js'
import { startBun } from './internal/bun.js'
import { required } from './internal/strict.js'

/**
 * A Caffeine HTTP application over HTTP/2 cleartext, HTTP/2 over TLS and HTTP/1.1, driven by `curl`, on the Node
 * adapter in this process and on the Bun adapter in a `bun` child process running against the built `dist/`. A row
 * skips where `curl` has no HTTP/2 support, and a Bun row where `bun` is not installed.
 */

const run = promisify(execFile)
const HAS_CURL_HTTP2 = (() => {
  const curl = spawnSync('curl', ['--version'], { encoding: 'utf8' })
  return curl.status === 0 && /^Features:.*\bHTTP2\b/m.test(curl.stdout)
})()
const HAS_BUN = spawnSync('bun', ['--version']).status === 0
const CONTINUE = /^< HTTP\/[\d.]+ 100/m
/** The last line `-w` prints: status, HTTP version and bytes uploaded. */
const STATUS_LINE = /\n\d{3} [\d.]+ \d+$/

const ROWS = (['node', 'bun'] as const).flatMap(adapter =>
  (['h2c', 'h2', 'http1'] as const).map(transport => [adapter, transport] as const),
)

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'caffeine-http2-e2e-'))
  await writeFile(join(dir, 'ca.pem'), testTLSCertificate())
  await writeFile(join(dir, 'over.bin'), randomBytes(1048576))
  await writeFile(join(dir, 'under.bin'), randomBytes(16384))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe.each(ROWS)('on %s over %s', (adapter, transport: Transport) => {
  describe.skipIf(!required('curl with HTTP/2', HAS_CURL_HTTP2) || (adapter === 'bun' && !required('bun', HAS_BUN)))(
    'with curl',
    () => {
      const VERSION = transport === 'http1' ? '1.1' : '2'
      let running: RunningApp | undefined
      let bunServer: Awaited<ReturnType<typeof startBun>> | undefined
      let origin: string

      beforeAll(async () => {
        if (adapter === 'node') {
          running = await startApp(app => app.server(() => http2Settings(transport)).mount(http2Routes()))
          origin = running.app.address!.origin
        } else {
          bunServer = await startBun(new URL('./_testdata/http2_bun.ts', import.meta.url), [transport])
          origin = bunServer.origin
        }
      })

      afterAll(async () => {
        await running?.close()
        await bunServer?.close()
      })

      // Read when a request is sent, not now: `dir` exists once the top-level `beforeAll` has run.
      const transportFlags = (): string[] =>
        ({
          h2c: ['--http2-prior-knowledge'],
          h2: ['--http2', '--cacert', join(dir, 'ca.pem')],
          http1: ['--http1.1'],
        })[transport]

      async function curl(path: string, extra: readonly string[]) {
        const { stdout, stderr }: { stdout: string; stderr: string } = await run('curl', [
          ...transportFlags(),
          '-sS',
          '-v',
          '-w',
          '\n%{http_code} %{http_version} %{size_upload}',
          ...extra,
          `${origin}${path}`,
        ]).catch((err: ExecFileException & { stdout: string; stderr: string }) => {
          // curl ends an upload it aborts with fewer bytes than its content-length, which the server resets as malformed
          // (RFC 9113 §8.1.1). Seen after the answer, that reset makes curl exit 92: what it received is still printed.
          if (err.code === 92 && STATUS_LINE.test(err.stdout)) {
            return { stdout: err.stdout, stderr: err.stderr }
          }
          throw err
        })
        const split = stdout.lastIndexOf('\n')
        const [status, version, uploaded] = stdout.slice(split + 1).split(' ')
        return {
          status: Number(status),
          version,
          uploaded: Number(uploaded),
          body: stdout.slice(0, split),
          stderr,
        }
      }

      const upload = (file: string) =>
        curl('/upload', [
          '--data-binary',
          `@${join(dir, file)}`,
          '-H',
          'content-type: application/octet-stream',
          '-H',
          'Expect: 100-continue',
          '--expect100-timeout',
          '30',
        ])

      it.runIf(transport !== 'http1')("shows no pseudo-header among the request's fields", async () => {
        const { status, version, body } = await curl('/fields', [])

        expect(status).toBe(200)
        expect(version).toBe(VERSION)
        expect(JSON.parse(body)).toEqual(['accept', 'host', 'user-agent'])
      })

      it.runIf(transport !== 'http1')('names the authority curl sent as the host', async () => {
        const { status, body } = await curl('/host', [])

        expect(status).toBe(200)
        expect(body).toBe(new URL(origin).host)
      })

      it('refuses an upload over the body limit with 413', async () => {
        const { status, version } = await upload('over.bin')

        expect([status, version]).toEqual([413, VERSION])
      })

      // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-06. A release that fixes it turns this red: drop the flag then.
      it(
        'sends no 100 Continue before refusing an upload over the body limit',
        { fails: adapter === 'bun' },
        async () => {
          const { stderr } = await upload('over.bin')

          expect(stderr).not.toMatch(CONTINUE)
        },
      )

      // Skipped on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-06. Once Bun has sent its own 100, how much curl sends before the
      // 413 is a race; the test above pins the deviation.
      it.skipIf(adapter === 'bun')('refuses an upload over the body limit before curl sends any of it', async () => {
        const { uploaded } = await upload('over.bin')

        expect(uploaded).toBe(0)
      })

      it('sends 100 Continue and reads an upload under the limit', async () => {
        const { status, version, uploaded, body, stderr } = await upload('under.bin')

        expect([status, version, uploaded, body]).toEqual([200, VERSION, 16384, '16384'])
        expect(stderr).toMatch(CONTINUE)
      })
    },
  )
})
