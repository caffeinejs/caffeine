import { describe, expect, it } from 'vitest'

import { memoryLoader } from './memory.js'

describe('memoryLoader', () => {
  const f = () => 'x'

  it('answers a source with the name as its filename', () => {
    expect(memoryLoader({ 'a.hbs': 'A', 'f.hbs': f }).load('a.hbs')).toEqual({ source: 'A', filename: 'a.hbs' })
  })

  it('answers a precompiled function as the same reference', () => {
    expect(memoryLoader({ 'a.hbs': 'A', 'f.hbs': f }).load('f.hbs')).toBe(f)
  })

  it('answers undefined for a name it does not hold, an inherited member included', () => {
    const loader = memoryLoader({ 'a.hbs': 'A', 'f.hbs': f })

    expect(loader.load('b.hbs')).toBe(undefined)
    expect(loader.load('toString')).toBe(undefined)
  })

  it('does not see a template added to the record after it was created', () => {
    const record: Record<string, string> = { 'a.hbs': 'A' }
    const loader = memoryLoader(record)

    record['late.hbs'] = 'L'

    expect(loader.load('late.hbs')).toBe(undefined)
  })
})
