import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { MiB } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import type { TestProject } from 'vitest/node'

import { createWebApplication } from '../../../application.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import { cors } from '../../cors/cors.js'
import { Router } from '../../routing/programmatic/programmatic.js'
import type { MultipartPart } from '../body.js'
import { multipart, multipartBody } from '../multipart.js'

// The origins the browser tests reach, injected with `inject('multipartOrigins')`: one server over cleartext HTTP/1.1,
// one over HTTP/2 with TLS.
interface MultipartOrigins {
  readonly http1: string
  readonly http2: string
}

declare module 'vitest' {
  export interface ProvidedContext {
    multipartOrigins: MultipartOrigins
  }
}

type Summary =
  | { name: string; value: string }
  | { name: string; filename: string; type: string; size: number; sha256: string }

const KEY = readFileSync(new URL('../../../_tests/_testdata/tls/localhost.key', import.meta.url))
const CERT = readFileSync(new URL('../../../_tests/_testdata/tls/localhost.crt', import.meta.url))

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function summarizeForm(form: FormData): Promise<Summary[]> {
  const out: Summary[] = []

  for (const [name, value] of form.entries() as Iterable<[string, string | File]>) {
    if (typeof value === 'string') {
      out.push({ name, value })
      continue
    }

    const bytes = new Uint8Array(await value.arrayBuffer())
    out.push({ name, filename: value.name, type: value.type, size: bytes.byteLength, sha256: digest(bytes) })
  }

  return out
}

async function summarizeParts(parts: AsyncIterable<MultipartPart>): Promise<Summary[]> {
  const out: Summary[] = []

  for await (const part of parts) {
    if (part.kind === 'field') {
      out.push({ name: part.name, value: part.value })
      continue
    }

    const bytes = new Uint8Array(await new Response(part.stream).arrayBuffer())
    out.push({
      name: part.name,
      filename: part.filename,
      type: part.type,
      size: bytes.byteLength,
      sha256: digest(bytes),
    })
  }

  return out
}

const routes = [
  new Router('/form').post('/').handler(async ctx => summarizeForm(await multipartBody(ctx).formData())),
  new Router('/parts').post('/').handler(async ctx => summarizeParts(multipartBody(ctx).parts())),
  // Refused by an `onRequest` hook before anything read the body, as an authorization hook refuses it.
  new Router('/refuse')
    .post('/')
    .onRequest(ctx => void ctx.status(401).body({ status: 401 }))
    .handler(() => {
      throw new Error('unreachable')
    }),
]

function build(extra: { http2?: true; https?: { key: Buffer; cert: Buffer } }) {
  return createWebApplication({ adapter: adapter() })
    .logger(b => b.use(newNoopLogger()))
    .use(cors(c => c.origins('*')))
    .use(multipart(m => m.maxFileSize(4 * MiB)))
    .server(() => ({ bodyLimit: 64 * MiB, listen: { host: '127.0.0.1', port: 0 }, ...extra }))
    .shutdown(s => s.shutdownTimeout(1 * Second))
    .mount(...routes)
}

// Starts the Caffeine servers the browser tests upload to, and provides their origins. They end with the returned
// function.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const started: { close(): Promise<void> }[] = []

  async function close(): Promise<void> {
    await Promise.all(started.splice(0).map(app => app.close()))
  }

  try {
    const http1 = build({})
    started.push(http1)
    await http1.run()

    const http2 = build({ http2: true, https: { key: KEY, cert: CERT } })
    started.push(http2)
    await http2.run()

    project.provide('multipartOrigins', { http1: http1.address!.origin, http2: http2.address!.origin })
  } catch (error) {
    await close()
    throw error
  }

  return close
}
