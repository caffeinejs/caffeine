import { KiB } from '@caffeinejs/std/bytes'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { $p, Args, BodyLimit, Controller, Post } from '../../index.js'
import { node } from '../../platform/node.testkit.js'
import type { MultipartPart } from './body.js'
import { multipart } from './multipart.js'
import { encode, field, file, type RawPart } from './multipart.testkit.js'
import { $multipart } from './pickers.js'

const BOUNDARY = 'pick-boundary'

const describeFile = async (doc: File | undefined) =>
  doc === undefined ? null : { name: doc.name, type: doc.type, text: await doc.text() }

@Controller('/pick')
class PickController {
  @Post('/file')
  @Args([$multipart.file('doc')])
  async file(doc: File | undefined) {
    return { doc: await describeFile(doc) }
  }

  @Post('/files')
  @Args([$multipart.files()])
  files(files: File[]) {
    return files.map(f => f.name)
  }

  @Post('/form')
  @Args([$multipart.formData()])
  form(form: FormData) {
    return [...form.entries()].map(([name, value]: [string, string | File]) => [
      name,
      value instanceof File ? value.name : value,
    ])
  }

  @Post('/parts')
  @Args([$multipart.parts(), $p.query('q')])
  async parts(parts: AsyncIterableIterator<MultipartPart>, q: string) {
    const read: unknown[] = []
    for await (const part of parts) {
      read.push(
        part.kind === 'field'
          ? [part.name, part.value]
          : [part.name, (await new Response(part.stream).arrayBuffer()).byteLength],
      )
    }
    return { q, read }
  }

  @Post('/two')
  @Args([$multipart.file('a'), $multipart.file('b')])
  two(a: File | undefined, b: File | undefined) {
    return [a?.name, b?.name]
  }

  @Post('/builder')
  @Args(p => [p.query('q'), $multipart.file()])
  async builder(q: string, doc: File | undefined) {
    return { q, doc: await describeFile(doc) }
  }

  @Post('/limited')
  @BodyLimit(1 * KiB)
  @Args([$multipart.files()])
  limited(files: File[]) {
    return files.length
  }
}

void [PickController]

const app = createWebApplication({ adapter: node() }).use(multipart())

beforeAll(() => app.bootstrap())
afterAll(() => app.close())

function upload(path: string, parts: readonly RawPart[]) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    body: encode(parts, BOUNDARY),
  })
}

describe('$multipart', () => {
  it('file(name) hands the handler the named file, and undefined when it is absent', async () => {
    const sent = await upload('/pick/file', [field('title', 't'), file('doc', 'a.txt', 'hello', 'text/plain')])
    expect(await sent.json()).toEqual({ doc: { name: 'a.txt', type: 'text/plain', text: 'hello' } })

    const absent = await upload('/pick/file', [field('title', 't')])
    expect(await absent.json()).toEqual({ doc: null })
  })

  it('files() hands every file, in order', async () => {
    const res = await upload('/pick/files', [file('a', 'a.txt', 'A'), field('x', 'y'), file('b', 'b.txt', 'B')])

    expect(await res.json()).toEqual(['a.txt', 'b.txt'])
  })

  it('formData() hands the whole form', async () => {
    const res = await upload('/pick/form', [field('x', 'y'), file('a', 'a.txt', 'A')])

    expect(await res.json()).toEqual([
      ['x', 'y'],
      ['a', 'a.txt'],
    ])
  })

  it('parts() streams the body beside another pick', async () => {
    const res = await upload('/pick/parts?q=1', [field('x', 'y'), file('a', 'a.bin', 'x'.repeat(5000))])

    expect(await res.json()).toEqual({
      q: '1',
      read: [
        ['x', 'y'],
        ['a', 5000],
      ],
    })
  })

  it('hands two named files picked together, the second sent first', async () => {
    const res = await upload('/pick/two', [file('b', 'b.txt', 'B'), file('a', 'a.txt', 'A')])

    expect(await res.json()).toEqual(['a.txt', 'b.txt'])
  })

  it('works inside an @Args builder', async () => {
    const res = await upload('/pick/builder?q=2', [file('doc', 'd.txt', 'D', 'text/plain')])

    expect(await res.json()).toEqual({ q: '2', doc: { name: 'd.txt', type: 'text/plain', text: 'D' } })
  })

  it('answers an upload over the route @BodyLimit with a 413', async () => {
    const res = await upload('/pick/limited', [file('a', 'a.bin', 'x'.repeat(2 * KiB))])

    expect(res.status).toBe(413)
  })
})
