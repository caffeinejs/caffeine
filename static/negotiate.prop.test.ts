import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CaffeineIoC } from '@caffeinejs/di'
import { createWebApplication, selectMediaType, type WebApplication } from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { fc, it } from '@fast-check/vitest'
import { afterAll, beforeAll, describe, expect } from 'vitest'

import { buildStatic } from './build/build.js'
import { staticFiles } from './static.js'

// The representations each mount serves, in the order `extensions` prefers them, with the type each is served as.
const REPRESENTATIONS = [
  { file: 'guide.html', type: 'text/html' },
  { file: 'guide.md', type: 'text/markdown' },
  { file: 'guide.txt', type: 'text/plain' },
] as const

const EXTENSIONS = ['.html', '.md', '.txt']
const TYPES = REPRESENTATIONS.map(({ type }) => type)

// Ranges a client may send: the served types in any case, wildcards, and types nothing serves.
const RANGE_TYPES = [...TYPES, 'TEXT/HTML', 'Text/Markdown', 'text/*', '*/*', 'application/json', 'image/png'] as const

// Weights as a client writes them. One above 1 lies outside RFC 9110's grammar, which says nothing of how to read it:
// it is read as written.
const WEIGHT = fc.option(fc.constantFrom('0', '0.001', '0.5', '0.9', '1', '2'), { nil: undefined })

const range = fc
  .record({
    type: fc.constantFrom(...RANGE_TYPES),
    q: WEIGHT,
    parameter: fc.option(fc.constantFrom('charset=utf-8', 'level=1'), { nil: undefined }),
  })
  .map(({ type, q, parameter }) =>
    [type, parameter, q === undefined ? undefined : `q=${q}`].filter(part => part !== undefined).join(';'),
  )

const accept = fc.array(range, { minLength: 1, maxLength: 6 }).map(ranges => ranges.join(', '))

// Header values of printable ASCII and tabs, the characters a field value holds besides obsolete text.
const anyHeader = fc
  .array(fc.oneof(fc.constant(0x09), fc.integer({ min: 0x20, max: 0x7e })), { maxLength: 120 })
  .map(codes => String.fromCharCode(...codes))

/** The file a mount must send for `header`: the one `selectMediaType` picks among the served types, or none. */
function expected(header: string): string | undefined {
  const type = selectMediaType(header.trim(), TYPES)

  return REPRESENTATIONS.find(representation => representation.type === type)?.file
}

describe('content negotiation (property)', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter>
  let origin: string
  let dir: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'caffeine-static-negotiate-prop-'))
    const preferred = join(dir, 'preferred')
    const strict = join(dir, 'strict')

    for (const root of [preferred, strict]) {
      await mkdir(root)
      await Promise.all(REPRESENTATIONS.map(({ file }) => writeFile(join(root, file), file)))
      await buildStatic({ root })
    }

    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .use(
        staticFiles(s =>
          s
            .serve(preferred, { negotiate: { extensions: EXTENSIONS } })
            .serve(strict, { prefix: '/strict', negotiate: { extensions: EXTENSIONS, unmatched: 'not-acceptable' } }),
        ),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    origin = (await app.run()).address.origin
  })

  afterAll(async () => {
    await app?.close()
    await rm(dir, { recursive: true, force: true })
  })

  const request = (path: string, header: string, method = 'GET') =>
    fetch(`${origin}${path}`, { method, headers: { accept: header } })

  it.prop([accept], { numRuns: 300 })(
    'sends the representation Accept rates highest, or the preferred one when it rates none',
    async header => {
      const res = await request('/guide', header)
      const body = await res.text()

      expect(res.status).toBe(200)
      expect(body).toBe(expected(header) ?? 'guide.html')
      expect(res.headers.get('content-type')).toBe(
        `${REPRESENTATIONS.find(({ file }) => file === body)!.type}; charset=utf-8`,
      )
      expect(res.headers.get('vary')).toBe('Accept, Accept-Encoding')
    },
  )

  it.prop([accept], { numRuns: 300 })(
    "answers 406 exactly when Accept rates no representation, where unmatched is 'not-acceptable'",
    async header => {
      const res = await request('/strict/guide', header)
      const body = await res.text()
      const file = expected(header)

      if (file === undefined) {
        expect(res.status).toBe(406)
        expect(res.headers.get('vary')).toBe('Accept')
        return
      }

      expect(res.status).toBe(200)
      expect(body).toBe(file)
    },
  )

  it.prop([accept], { numRuns: 200 })('answers HEAD with the headers GET answers with', async header => {
    const get = await request('/guide', header)
    await get.arrayBuffer()
    const head = await request('/guide', header, 'HEAD')

    expect(await head.text()).toBe('')
    expect(head.status).toBe(get.status)
    for (const name of ['content-type', 'content-length', 'etag', 'vary']) {
      expect(head.headers.get(name)).toBe(get.headers.get(name))
    }
  })

  it.prop([anyHeader], { numRuns: 500 })(
    'answers any Accept of printable ASCII and tabs with a representation or a 406, never a failure',
    async header => {
      const preferred = await request('/guide', header)
      const strict = await request('/strict/guide', header)
      const body = await preferred.text()
      await strict.arrayBuffer()

      expect(preferred.status).toBe(200)
      expect(REPRESENTATIONS.map(({ file }) => file)).toContain(body)
      expect(strict.status).toBe(expected(header) === undefined ? 406 : 200)
    },
  )
})
