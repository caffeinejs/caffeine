import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { fileLoader } from './fs.js'

const rootA = fileURLToPath(new URL('./_testdata/a', import.meta.url))
const rootB = fileURLToPath(new URL('./_testdata/b', import.meta.url))

describe('fileLoader', () => {
  const loader = fileLoader([rootA, rootB])

  it('answers from the first root that has the file', async () => {
    expect(await loader.load('hello.txt')).toEqual({ source: 'a', filename: join(rootA, 'hello.txt') })
  })

  it('falls through to a later root for a file the first lacks', async () => {
    expect(await loader.load('only-b.txt')).toEqual({ source: 'only b', filename: join(rootB, 'only-b.txt') })
  })

  it('reads a file in a nested directory', async () => {
    expect(await loader.load('nested/deep.txt')).toMatchObject({ source: 'deep' })
  })

  it('answers undefined for a directory and for a file no root has', async () => {
    expect(await loader.load('nested')).toBe(undefined)
    expect(await loader.load('nope.txt')).toBe(undefined)
  })

  it('answers undefined for a name that climbs out of the root', async () => {
    expect(await fileLoader(rootA).load('../b/hello.txt')).toBe(undefined)
  })

  it.each([[[]], ['']])('refuses %j as roots', roots => {
    expect(() => fileLoader(roots)).toThrow(expect.objectContaining({ code: 'ERR_TEMPLATING_CONFIGURATION' }))
  })
})
