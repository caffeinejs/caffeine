import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { mediaTypeEssence, selectMediaType } from './serializer.js'

const OFFERED = ['text/html', 'text/markdown', 'text/plain', 'application/json'] as const

// Ranges a client may send: the offered types in any case, the wildcards, and types nothing offers.
const TYPES = [...OFFERED, 'TEXT/HTML', 'Text/Markdown', 'text/*', 'application/*', '*/*', 'image/png'] as const

// Weights as a client writes them. One above 1 lies outside RFC 9110's grammar, which says nothing of how to read it:
// it is read as written.
const WEIGHT = fc.option(fc.constantFrom('0', '0.0', '0.001', '0.5', '0.500', '0.9', '1', '1.000', '2', '1.5'), {
  nil: undefined,
})

// Parameters other than the weight, which selection ignores.
const PARAMETER = fc.constantFrom('charset=utf-8', 'level=1', 'profile="a,b;c"', 'format=flowed')

const range = fc.record({
  type: fc.constantFrom(...TYPES),
  q: WEIGHT,
  parameters: fc.array(PARAMETER, { maxLength: 2 }),
  spaced: fc.boolean(),
})

type Range = {
  readonly type: string
  readonly q: string | undefined
  readonly parameters: readonly string[]
  readonly spaced: boolean
}

// One range per type, in any case: RFC 9110 leaves a type named twice to the server, so the model does not guess.
const ranges = fc.uniqueArray(range, { minLength: 1, maxLength: 8, selector: ({ type }) => type.toLowerCase() })

const offered = fc.shuffledSubarray([...OFFERED], { minLength: 1 })

function headerOf(ranges: readonly Range[]): string {
  return ranges
    .map(({ type, q, parameters, spaced }) => {
      const separator = spaced ? ' ; ' : ';'
      const all = q === undefined ? parameters : [...parameters, `q=${q}`]

      return `${[type, ...all].join(separator)}${spaced ? ' ' : ''}`
    })
    .join(',')
}

/**
 * The weight RFC 9110 §12.5.1 gives `type`, written apart from the code under test: the most specific range that
 * matches it decides, an exact type over `type/*` over `*`/`*`, and a type no range matches is not acceptable.
 */
function weightOf(ranges: readonly Range[], type: string): number {
  const [major] = type.split('/')
  const specificity = (candidate: string): number => {
    const lower = candidate.toLowerCase()

    if (lower === type) {
      return 3
    }

    if (lower === `${major}/*`) {
      return 2
    }

    return lower === '*/*' ? 1 : 0
  }

  const best = ranges
    .filter(({ type: candidate }) => specificity(candidate) > 0)
    .toSorted((a, b) => specificity(b.type) - specificity(a.type))[0]

  return best === undefined ? 0 : best.q === undefined ? 1 : Number(best.q)
}

describe('selectMediaType (property)', () => {
  it.prop([ranges, offered], { numRuns: 2000 })(
    'selects a type of the highest weight, and nothing when every weight is zero',
    (ranges, offered) => {
      const selected = selectMediaType(headerOf(ranges), offered)
      const best = Math.max(...offered.map(type => weightOf(ranges, type)))

      if (best <= 0) {
        expect(selected).toBe(undefined)
        return
      }

      expect(offered).toContain(selected)
      expect(weightOf(ranges, selected!)).toBe(best)
    },
  )

  it.prop([ranges, offered], { numRuns: 1000 })(
    'never selects a type whose most specific range rates it zero',
    (ranges, offered) => {
      const selected = selectMediaType(headerOf(ranges), offered)

      if (selected !== undefined) {
        expect(weightOf(ranges, selected)).toBeGreaterThan(0)
      }
    },
  )

  it.prop([ranges, offered], { numRuns: 1000 })(
    'selects the same type whatever parameters other than the weight the ranges carry',
    (ranges, offered) => {
      const bare = ranges.map(range => ({ ...range, parameters: [] }))

      expect(selectMediaType(headerOf(ranges), offered)).toBe(selectMediaType(headerOf(bare), offered))
    },
  )

  it.prop([ranges, offered], { numRuns: 1000 })(
    'selects the same type whatever case the ranges are written in',
    (ranges, offered) => {
      const upper = ranges.map(range => ({ ...range, type: range.type.toUpperCase() }))

      expect(selectMediaType(headerOf(upper), offered)).toBe(selectMediaType(headerOf(ranges), offered))
    },
  )

  it.prop([fc.constantFrom(undefined, '', ' ', '\t'), offered])(
    'selects the first offered when the header is absent or blank',
    (accept, offered) => {
      expect(selectMediaType(accept, offered)).toBe(offered[0])
    },
  )

  it.prop([fc.constantFrom('*/*', '*/*;q=1', '*/*;q=0.5'), offered])(
    'selects the first offered for a wildcard alone',
    (accept, offered) => {
      expect(selectMediaType(accept, offered)).toBe(offered[0])
    },
  )

  it.prop([fc.string({ maxLength: 200 }), offered], { numRuns: 2000 })(
    'answers any header with one of the offered types or nothing, and never throws',
    (accept, offered) => {
      const selected = selectMediaType(accept, offered)

      expect(selected === undefined || offered.includes(selected as (typeof OFFERED)[number])).toBe(true)
    },
  )
})

// The header comes from the client: the essence must be what the whole text before the first `;` reads as, whatever it
// holds, so no crafted value is classed as another type.
describe('mediaTypeEssence', () => {
  it.prop([fc.string({ unit: fc.constantFrom('a', 'B', '/', ';', ' ', '\t', '=', '"', 'Ä', 'ı') })])(
    'is the text before the first ";", trimmed and lower-cased',
    value => {
      expect(mediaTypeEssence(value)).toBe(value.split(';', 1)[0].trim().toLowerCase())
    },
  )
})
