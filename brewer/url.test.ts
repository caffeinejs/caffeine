import { runInNewContext } from 'node:vm'

import { describe, expect, it } from 'vitest'

import { ErrBrewQueryValue } from './errors.js'
import { buildQuery } from './url.js'

const ISO = '2026-10-01T12:34:56.789Z'
const AT = new Date(ISO)
const IN_URL = '2026-10-01T12%3A34%3A56.789Z' // ISO as both clients percent-encode it in a query
const foreignDate = (): Date => runInNewContext(`new Date('${ISO}')`) as Date
const calledADate = { [Symbol.toStringTag]: 'Date', toString: () => 'not-a-date' }

describe('buildQuery with Dates', () => {
  it.each([
    ['a Date', { since: AT }, `?since=${IN_URL}`],
    ['each Date of a list, empty items left out', { day: [AT, null, 'x', undefined] }, `?day=${IN_URL}&day=x`],
    ['a Date from another realm', { since: foreignDate() }, `?since=${IN_URL}`],
    ['an object that only calls itself a Date, as String() writes it', { since: calledADate }, '?since=not-a-date'],
  ])('renders %s', (_case, query, expected) => {
    expect(buildQuery(query)).toBe(expected)
  })

  // The key is named only in the message, so the message is read for it.
  it.each([
    [{ since: new Date('x') }, '"since"'],
    [{ day: [AT, new Date('x')] }, '"day"'],
  ])('refuses an invalid Date in %o, naming its key', (query, named) => {
    let error: unknown
    try {
      buildQuery(query)
    } catch (e) {
      error = e
    }

    expect(error).toBeInstanceOf(ErrBrewQueryValue)
    expect((error as ErrBrewQueryValue).code).toBe('ERR_BREW_QUERY_VALUE')
    expect((error as ErrBrewQueryValue).message).toContain(named)
  })

  it.each([
    ['a line feed', '\n', '\\n'],
    ['a carriage return', '\r', '\\r'],
    ['a next line', '\u0085', '\\u0085'],
    ['a line separator', '\u2028', '\\u2028'],
    ['a paragraph separator', '\u2029', '\\u2029'],
  ])('names a key holding %s escaped, so the message cannot forge a line', (_case, raw, escaped) => {
    let error: unknown
    try {
      buildQuery({ [`a${raw}forged`]: new Date('x') })
    } catch (e) {
      error = e
    }

    expect(error).toBeInstanceOf(ErrBrewQueryValue)
    expect((error as ErrBrewQueryValue).message).not.toContain(`a${raw}forged`)
    expect((error as ErrBrewQueryValue).message).toContain(`"a${escaped}forged"`)
  })
})
