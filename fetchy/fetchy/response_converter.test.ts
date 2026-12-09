import { describe, expect, it, vi } from 'vitest'

import { JSONResponseConverter } from './response_converter.js'

const ISO = '2026-10-01T12:34:56.789Z'
const AT = new Date(ISO)
const revive = (_key: string, value: unknown) => (value === ISO ? new Date(ISO) : value)

describe('JSONResponseConverter', () => {
  it('leaves ISO strings as strings without a reviver', async () => {
    const converted = await new JSONResponseConverter().convert(new Response(JSON.stringify({ at: ISO })))

    expect(converted).toEqual({ at: ISO })
  })

  it('hands every key to the reviver, the whole body last under an empty key', async () => {
    const reviver = vi.fn((_key: string, value: unknown) => value)

    await new JSONResponseConverter({ reviver }).convert(new Response('{"a":1,"b":[2]}'))

    expect(reviver.mock.calls.map(([key]) => key)).toEqual(['a', '0', 'b', ''])
  })

  it('turns the strings a reviver picks into Dates, nested and in arrays', async () => {
    const body = JSON.stringify({ at: ISO, nested: { at: ISO }, list: [ISO] })

    const converted = await new JSONResponseConverter({ reviver: revive }).convert(new Response(body))

    expect(converted).toEqual({ at: AT, nested: { at: AT }, list: [AT] })
  })

  it('keeps a reviver to the instance it was given to', async () => {
    const withReviver = new JSONResponseConverter({ reviver: revive })
    const plain = new JSONResponseConverter()

    expect(await withReviver.convert(new Response(JSON.stringify({ at: ISO })))).toEqual({ at: AT })
    expect(await plain.convert(new Response(JSON.stringify({ at: ISO })))).toEqual({ at: ISO })
  })

  it('converts a 204 to undefined without calling the reviver', async () => {
    const reviver = vi.fn(revive)

    const converted = await new JSONResponseConverter({ reviver }).convert(new Response(null, { status: 204 }))

    expect(converted).toBe(undefined)
    expect(reviver).toHaveBeenCalledTimes(0)
  })

  it('converts an empty 200 to undefined without calling the reviver', async () => {
    const reviver = vi.fn(revive)

    const converted = await new JSONResponseConverter({ reviver }).convert(new Response('', { status: 200 }))

    expect(converted).toBe(undefined)
    expect(reviver).toHaveBeenCalledTimes(0)
  })

  it('rejects with what the reviver throws', async () => {
    const err = new Error('x')
    const reviver = () => {
      throw err
    }

    await expect(new JSONResponseConverter({ reviver }).convert(new Response('{"a":1}'))).rejects.toBe(err)
  })

  it('rejects malformed JSON with a SyntaxError, a reviver set', async () => {
    await expect(new JSONResponseConverter({ reviver: revive }).convert(new Response('{'))).rejects.toBeInstanceOf(
      SyntaxError,
    )
  })
})
