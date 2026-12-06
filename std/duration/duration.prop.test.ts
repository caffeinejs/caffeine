import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import {
  duration,
  DURATION_PATTERN,
  ErrInvalidDuration,
  formatDuration,
  nanoseconds,
  parseDuration,
  round,
  truncate,
} from './index.js'

const pattern = new RegExp(DURATION_PATTERN)

const LIMIT = 2n ** 63n

// Each unit spelling and its length in nanoseconds: Go's constants, plus the day.
const UNIT_NANOSECONDS: Readonly<Record<string, bigint>> = {
  ns: 1n,
  us: 1_000n,
  µs: 1_000n,
  μs: 1_000n,
  ms: 1_000_000n,
  s: 1_000_000_000n,
  m: 60_000_000_000n,
  h: 3_600_000_000_000n,
  d: 86_400_000_000_000n,
}

const ANY_UNIT = fc.constantFrom(...Object.keys(UNIT_NANOSECONDS))

// Duration text, and the span it names exactly in nanoseconds.
interface Written {
  readonly text: string
  readonly ns: bigint
}

// One number and its unit. The span is the whole part times the unit, plus the fraction's share truncated to the
// nanosecond, every digit counted.
function part(
  units: fc.Arbitrary<string>,
  whole: (unit: bigint) => fc.Arbitrary<bigint>,
  fraction: fc.Arbitrary<string | undefined>,
): fc.Arbitrary<Written> {
  return units.chain(unit => {
    const u = UNIT_NANOSECONDS[unit]!
    return fc.tuple(whole(u), fraction, fc.nat({ max: 2 }), fc.boolean()).map(([w, f, zeros, bare]) => {
      const share = f ? (BigInt(f) * u) / 10n ** BigInt(f.length) : 0n
      const number = bare && w === 0n && f ? `.${f}` : `${'0'.repeat(zeros)}${w}${f === undefined ? '' : `.${f}`}`
      return { text: number + unit, ns: w * u + share }
    })
  })
}

// One part or more, summed.
function written(parts: fc.Arbitrary<Written>, maxLength: number): fc.Arbitrary<Written> {
  return fc.array(parts, { minLength: 1, maxLength }).map(each => ({
    text: each.map(p => p.text).join(''),
    ns: each.reduce((sum, p) => sum + p.ns, 0n),
  }))
}

const FRACTION = fc.option(fc.stringMatching(/^\d{0,40}$/), { nil: undefined })
const SMALL_WHOLE = () => fc.bigInt({ min: 0n, max: 999n })
// Up to the bound in each unit, small values as often as large ones.
const ANY_WHOLE = (unit: bigint) => fc.oneof(SMALL_WHOLE(), fc.bigInt({ min: 0n, max: (LIMIT - 1n) / unit }))

// Text that names a span or is zero throughout: never one the parser refuses as reading as 0.
function readable(w: Written): boolean {
  return w.ns > 0n || !/[1-9]/.test(w.text)
}

// Thousands of days at most, far from Go's bound, so every one of these parses.
const DURATION_TEXT = written(part(ANY_UNIT, SMALL_WHOLE, FRACTION), 5)
  .filter(readable)
  .map(w => w.text)

// The nearest double of milliseconds to an exact count of nanoseconds. JavaScript reads decimal text of up to 20
// significant digits as its nearest double, so this is the reference conversion.
function millisecondsOf(ns: bigint): number {
  const magnitude = ns < 0n ? -ns : ns
  const text = `${magnitude / 1_000_000n}.${String(magnitude % 1_000_000n).padStart(6, '0')}`
  return ns < 0n ? -Number(text) : Number(text)
}

// What parseDuration must do with `sign + w.text`: refuse past the bound, refuse a non-zero text that reads as 0, or
// read the exact span.
function expectRead(sign: string, w: Written): void {
  const text = sign + w.text
  if (w.ns > LIMIT || (sign !== '-' && w.ns === LIMIT)) {
    expect(() => parseDuration(text)).toThrow(`Cannot parse duration "${text}": out of range`)
  } else if (readable(w)) {
    expect(parseDuration(text)).toBe(millisecondsOf(sign === '-' ? -w.ns : w.ns))
  } else {
    expect(() => parseDuration(text)).toThrow(`Cannot parse duration "${text}": reads as 0`)
  }
}

const SIGN = fc.constantFrom('', '+', '-')

// Spans as whole nanoseconds, few enough that a double of milliseconds still tells each nanosecond apart.
const NANOSECONDS = fc.integer({ min: -(2 ** 48), max: 2 ** 48 })

// Whether the parser takes the text for a duration: it reads it, or reads it and finds it too long or 0.
function parses(text: string): boolean {
  try {
    parseDuration(text)
    return true
  } catch (error) {
    if (!(error instanceof ErrInvalidDuration)) {
      throw error
    }

    return error.message.includes('out of range') || error.message.includes('reads as 0')
  }
}

describe('parseDuration (property)', () => {
  // `DURATION_PATTERN` is what configuration validates and `parseDuration` what then reads the value. A text the
  // pattern admits but the parser refuses fails at bootstrap() as a decode error rather than a validation issue;
  // one the parser reads but the pattern refuses can never be configured. Text close to the grammar is where the
  // two would part, so most candidates are grammatical text with one character added or taken away.
  const nearText = fc.oneof(
    DURATION_TEXT,
    fc
      .tuple(DURATION_TEXT, fc.nat(), fc.constantFrom(' ', '.', '-', '+', 'x', 'e', '0', 'µ', 'μ', 'm', 's', 'd'))
      .map(([text, at, inserted]) => {
        const index = at % (text.length + 1)
        return text.slice(0, index) + inserted + text.slice(index)
      }),
    fc.tuple(DURATION_TEXT, fc.nat()).map(([text, at]) => {
      const index = at % text.length
      return text.slice(0, index) + text.slice(index + 1)
    }),
    fc.string(),
    fc.string({ unit: 'grapheme' }),
  )

  it.prop([nearText], { numRuns: 1_000 })('agrees with DURATION_PATTERN on every unsigned text', text => {
    expect(pattern.test(text)).toBe(parses(text) && !/^[-+]/.test(text))
  })

  // Go reads a sum of parts; a parser that let one part shadow another would read `1h30m` as one of them.
  const smallText = written(
    part(fc.constantFrom('ns', 'us', 'µs', 'ms', 's', 'm', 'h'), () => fc.bigInt({ min: 0n, max: 9n }), FRACTION),
    3,
  )
    .filter(readable)
    .map(w => w.text)

  it.prop([smallText, smallText])('adds its parts up', (first, second) => {
    expect(nanoseconds(parseDuration(first + second))).toBe(
      nanoseconds(parseDuration(first)) + nanoseconds(parseDuration(second)),
    )
  })

  const wholeAmountOfUnit = ANY_UNIT.chain(unit =>
    fc.tuple(fc.constant(unit), fc.bigInt({ min: 0n, max: (LIMIT - 1n) / UNIT_NANOSECONDS[unit]! })),
  )

  it.prop([wholeAmountOfUnit])('scales a whole amount by its unit, up to the bound', ([unit, amount]) => {
    expect(parseDuration(`${amount}${unit}`)).toBe(millisecondsOf(amount * UNIT_NANOSECONDS[unit]!))
  })

  it.prop([DURATION_TEXT])('reads a sign as Go does', text => {
    expect(nanoseconds(parseDuration(`-${text}`))).toBe(nanoseconds(-parseDuration(text)))
    expect(parseDuration(`+${text}`)).toBe(parseDuration(text))
  })

  // The model: each part exact, cut at the nanosecond, summed, then rounded once to the nearest double.
  it.prop([SIGN, written(part(ANY_UNIT, ANY_WHOLE, FRACTION), 4)], { numRuns: 1_000 })(
    'reads any text as its exact span, rounded once to the nearest millisecond double',
    (sign, w) => expectRead(sign, w),
  )

  // Spans under a nanosecond: read as nothing beside a longer part, refused when nothing longer is written.
  const tinyFraction = fc
    .tuple(fc.nat({ max: 12 }), fc.stringMatching(/^\d{1,6}$/))
    .map(([zeros, digits]) => '0'.repeat(zeros) + digits)
  it.prop(
    [
      SIGN,
      written(
        part(ANY_UNIT, () => fc.constant(0n), tinyFraction),
        3,
      ),
    ],
    { numRuns: 1_000 },
  )('refuses text that names a span but reads as 0, rather than read it as none', (sign, w) => expectRead(sign, w))

  // A fraction of 19 to 40 digits a few units of its last digit either side of a whole nanosecond of the unit. The
  // span lands on the right side only if every digit counts.
  const nearNanosecond = fc.constantFrom('m', 'h', 'd').chain(unit => {
    const u = UNIT_NANOSECONDS[unit]!
    return fc
      .tuple(fc.bigInt({ min: 1n, max: u - 1n }), fc.integer({ min: 19, max: 40 }), fc.bigInt({ min: -2n, max: 2n }))
      .map(([ns, digits, nudge]): Written => {
        const scale = 10n ** BigInt(digits)
        const fraction = (ns * scale) / u + nudge
        return { text: `0.${String(fraction).padStart(digits, '0')}${unit}`, ns: (fraction * u) / scale }
      })
  })

  it.prop([SIGN, nearNanosecond], { numRuns: 1_000 })(
    'reads a long fraction beside a whole nanosecond on the side it is written',
    (sign, w) => expectRead(sign, w),
  )

  // A whole number of milliseconds is a finite decimal of these units when divisible by `divisor`:
  // ms / 60_000 = (ms / 3) * 5 / 10^5, ms / 3_600_000 = (ms / 9) * 25 / 10^7, ms / 86_400_000 = (ms / 27) * 3_125 / 10^10.
  const EXACT_DECIMAL = [
    { unit: 's', divisor: 1n, multiplier: 1n, places: 3 },
    { unit: 'm', divisor: 3n, multiplier: 5n, places: 5 },
    { unit: 'h', divisor: 9n, multiplier: 25n, places: 7 },
    { unit: 'd', divisor: 27n, multiplier: 3_125n, places: 10 },
  ] as const
  const MAX_MILLISECONDS = (LIMIT - 1n) / 1_000_000n

  const wholeMilliseconds = fc
    .tuple(fc.constantFrom(...EXACT_DECIMAL), fc.bigInt({ min: 0n, max: MAX_MILLISECONDS }), fc.nat({ max: 8 }))
    .map(([{ unit, divisor, multiplier, places }, any, zeros]) => {
      const ms = any - (any % divisor)
      const digits = String((ms / divisor) * multiplier).padStart(places + 1, '0')
      return {
        ms,
        text: `${digits.slice(0, -places)}.${digits.slice(-places)}${'0'.repeat(zeros)}${unit}`,
      }
    })

  // Whole seconds stay whole: a cookie or HSTS max-age refuses anything else.
  it.prop([wholeMilliseconds], { numRuns: 1_000 })(
    'reads a whole number of milliseconds exactly, written as a fraction of any unit, at any length',
    ({ ms, text }) => {
      expect(parseDuration(text)).toBe(Number(ms))
    },
  )

  const fractionWithTrailingZeros = fc.tuple(
    fc.integer({ min: 1, max: 999 }),
    fc.stringMatching(/^\d{1,18}$/),
    ANY_UNIT,
    fc.integer({ min: 1, max: 40 }),
  )

  it.prop([fractionWithTrailingZeros])(
    'reads trailing zeros after the point as nothing, however many',
    ([whole, fraction, unit, zeros]) => {
      expect(parseDuration(`${whole}.${fraction}${'0'.repeat(zeros)}${unit}`)).toBe(
        parseDuration(`${whole}.${fraction}${unit}`),
      )
    },
  )
})

describe('formatDuration (property)', () => {
  // What a log line or an error message prints, a reader may paste back into configuration.
  it.prop([NANOSECONDS])('reads back what it writes, to the nanosecond', ns => {
    expect(nanoseconds(parseDuration(formatDuration(ns / 1e6)))).toBe(ns)
  })

  it.prop([fc.integer({ min: -9e9, max: 9e9 })])('reads back a whole number of milliseconds exactly', ms => {
    expect(parseDuration(formatDuration(ms))).toBe(ms)
  })

  it.prop([fc.double({ min: 0, max: 9e12, noNaN: true })])('writes text DURATION_PATTERN admits', d => {
    expect(pattern.test(formatDuration(d))).toBe(true)
  })

  it.prop([fc.double({ min: 0, max: 9e12, noNaN: true })])('writes a negative span with a minus in front', d => {
    const positive = formatDuration(d)

    expect(formatDuration(-d)).toBe(positive === '0s' ? '0s' : `-${positive}`)
  })
})

describe('truncate and round (property)', () => {
  const step = fc.integer({ min: 1, max: 2 ** 40 })

  it.prop([NANOSECONDS, step])('truncate goes toward zero, to a multiple of the step', (ns, by) => {
    const truncated = nanoseconds(truncate(ns / 1e6, by / 1e6))

    expect(Math.abs(truncated % by)).toBe(0)
    expect(Math.abs(truncated)).toBeLessThanOrEqual(Math.abs(ns))
    expect(Math.abs(ns - truncated)).toBeLessThan(by)
  })

  it.prop([NANOSECONDS, step])('round goes to the nearest multiple of the step, a tie away from zero', (ns, by) => {
    const rounded = nanoseconds(round(ns / 1e6, by / 1e6))
    const off = Math.abs(ns - rounded)

    expect(Math.abs(rounded % by)).toBe(0)
    expect(off * 2).toBeLessThanOrEqual(by)
    if (off * 2 === by) {
      expect(Math.abs(rounded)).toBeGreaterThan(Math.abs(ns))
    }
  })
})

describe('duration (property)', () => {
  // A third-party option reached through `duration(...)` gets the same span a Caffeine option would.
  it.prop([fc.double({ noNaN: true, noDefaultInfinity: true })])('passes any finite number through', n => {
    expect(duration(n)).toBe(n)
  })

  it.prop([DURATION_TEXT])('reads text as parseDuration does', text => {
    expect(duration(text)).toBe(parseDuration(text))
  })
})
