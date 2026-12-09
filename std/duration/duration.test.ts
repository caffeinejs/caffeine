import { describe, it, expect } from 'vitest'

import {
  abs,
  Day,
  duration,
  DURATION_PATTERN,
  ErrInvalidDuration,
  formatDuration,
  Hour,
  hours,
  MAX_TIMER_DELAY,
  Microsecond,
  microseconds,
  Millisecond,
  milliseconds,
  Minute,
  minutes,
  Nanosecond,
  nanoseconds,
  parseDuration,
  round,
  Second,
  seconds,
  truncate,
} from './index.js'

const pattern = new RegExp(DURATION_PATTERN)

// Go's own `parseDurationTests`, unsigned, with the expected span in nanoseconds, plus `d`.
// Every row is checked against the parser and the pattern alike: the pattern is what configuration validates, so
// a value it admits must parse, and to the same span Go would read.
const VALID: ReadonlyArray<readonly [text: string, nanoseconds: number]> = [
  ['0', 0],
  ['5s', 5e9],
  ['30s', 30e9],
  ['1478s', 1478e9],
  ['5.0s', 5e9],
  ['5.6s', 5.6e9],
  ['5.s', 5e9],
  ['.5s', 5e8],
  ['1.0s', 1e9],
  ['1.00s', 1e9],
  ['1.004s', 1.004e9],
  ['1.0040s', 1.004e9],
  ['100.00100s', 100.001e9],
  ['10ns', 10],
  ['11us', 11e3],
  ['12µs', 12e3], // U+00B5 micro sign
  ['12μs', 12e3], // U+03BC Greek small letter mu
  ['13ms', 13e6],
  ['14s', 14e9],
  ['15m', 15 * 60e9],
  ['16h', 16 * 3600e9],
  ['3h30m', 3.5 * 3600e9],
  ['10.5s4m', 4 * 60e9 + 10.5e9],
  ['1h2m3s4ms5us6ns', 3600e9 + 2 * 60e9 + 3e9 + 4e6 + 5e3 + 6],
  ['39h9m14.425s', 39 * 3600e9 + 9 * 60e9 + 14.425e9],
  ['52763797000ns', 52763797000],
  // More than 9 digits after the point: the fraction is read as Go reads it, not cut at nanoseconds.
  ['0.100000000000000000000h', 6 * 60e9],
  ['0.830103483285477580700h', 49 * 60e9 + 48e9 + 372539827],
  // Read exactly, then cut at the nanosecond: Go's floating point reads these two as 20m and 1s.
  ['0.3333333333333333333h', 20 * 60e9 - 1],
  ['0.9999999999999999999s', 1e9 - 1],
  // The largest span, 2^63 - 1 nanoseconds, which a double holds as 2^63.
  ['9223372036854775807ns', 2 ** 63],
  ['9223372036854775.807us', 2 ** 63],
  ['9223372036s854ms775us807ns', 2 ** 63],
  // Days, which Go leaves out: exactly 24 hours each.
  ['7d', 7 * 86400e9],
  ['1d12h', 36 * 3600e9],
  ['1.5d', 36 * 3600e9],
  ['2562047h', 2562047 * 3600e9],
]

// Outside the grammar. The parser throws for each and the pattern refuses each, so no misspelling reaches a timer
// as `0`, the way the previous parser read it.
const INVALID: readonly string[] = [
  '',
  '3', // a number with no unit
  '-',
  's',
  '.',
  '-.',
  '.s',
  '+.s',
  '\x85\x85',
  '\xffff',
  'hello \xffff world',
  '�',
  '1h30', // the last number has no unit
  '10x',
  '5 hours',
  '1 h',
  '1hm',
  '1e3s',
  '0x10s',
  'constructor', // a unit is looked up by name, not on an object's prototype
  '1h ',
  ' 1h',
]

describe('parseDuration', () => {
  it.each(VALID)('reads %o', (text, ns) => {
    expect(parseDuration(text)).toBe(ns / 1e6)
  })

  it.each(INVALID)('refuses %o', text => {
    expect(() => parseDuration(text)).toThrow(ErrInvalidDuration)
  })

  it('reads a sign, as Go does', () => {
    expect(parseDuration('-5s')).toBe(-5 * Second)
    expect(parseDuration('+5s')).toBe(5 * Second)
    expect(parseDuration('-2m3.4s')).toBe(-(2 * Minute + 3.4 * Second))
    expect(parseDuration('-0')).toBe(0)
    expect(parseDuration('+0')).toBe(0)
  })

  it('reads a span in milliseconds, whatever its unit', () => {
    expect(parseDuration('1.1s')).toBe(1_100)
    expect(parseDuration('300ms')).toBe(300)
    expect(parseDuration('1.5h')).toBe(5_400_000)
  })

  // A double of nanoseconds rounds past 2^53, about 104 days, and a fraction scaled in floating point or cut short
  // lands below a whole span: a whole number of seconds must stay whole, as a cookie or HSTS max-age requires.
  it.each([
    ['0.05000000000000m', 3_000],
    ['5000000001s', 5_000_000_001_000],
    ['4611686019s', 4_611_686_019_000],
    ['2562047h47m16.854s', 9_223_372_036_854],
    ['1.000000001s', 1_000.000001],
    // The last digit carries the span across a whole nanosecond, and a whole second.
    ['0.16666666666666666667h', 600_000],
    ['0.9333333333333333334m', 56_000],
    ['0.33333333333333333334m', 20_000],
  ])('reads %o exactly', (text, ms) => {
    expect(parseDuration(text)).toBe(ms)
  })

  // Read as 0, such text would turn off whatever it configures: a timeout, a lifetime, HSTS.
  it.each(['0.1ns', '0.9ns', '-0.1ns', '+0.1ns', '0.0000000001s', '.000001us', '0.4ns0.4ns', '0.6ns0.6ns'])(
    'refuses %o, not zero but read as 0 once each number is cut to whole nanoseconds',
    text => {
      expect(() => parseDuration(text)).toThrow(ErrInvalidDuration)
      expect(() => parseDuration(text)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DURATION' }))
      expect(() => parseDuration(text)).toThrow(`Cannot parse duration "${text}": reads as 0`)
    },
  )

  it.each(['0ns', '0.0s', '00s', '-0s', '.0h', '0h0m0.000s'])('reads %o as 0', text => {
    expect(parseDuration(text)).toBe(0)
  })

  it('drops a fraction of a nanosecond next to a longer span', () => {
    expect(parseDuration('1.5ns')).toBe(Nanosecond)
    expect(parseDuration('1s0.1ns')).toBe(Second)
  })

  it('says what is wrong', () => {
    expect(() => parseDuration('1h30')).toThrow('Cannot parse duration "1h30": a number has no unit')
    expect(() => parseDuration('5 hours')).toThrow('Cannot parse duration "5 hours": unknown unit " hours"')
    expect(() => parseDuration('3000000h')).toThrow('Cannot parse duration "3000000h": out of range')
  })

  // Summed exactly, as Go sums its int64: 2^63 - 1 nanoseconds ahead, 2^63 back, and not one more either way.
  it.each([
    '9223372036854775808ns',
    '9223372036854775810ns',
    '-9223372036854775809ns',
    '9223372036854776us',
    '9223372036854775.808us',
    '9223372036854ms775us808ns',
    // A sum one past the bound either way, though no part is.
    '9223372036854ms775us809ns',
    '-9223372036854ms775us809ns',
    // A fraction carrying one part past it.
    '9223372036854775.809us',
    '-9223372036854775.809us',
  ])('refuses %o, one past the bound', text => {
    expect(() => parseDuration(text)).toThrow(`Cannot parse duration "${text}": out of range`)
  })

  it.each([
    '-9223372036854775808ns',
    '-9223372036854775.808us',
    '-9223372036s854ms775us808ns',
    '-2562047h47m16.854775808s',
  ])('reads %o, the bound going back', text => {
    expect(parseDuration(text)).toBe(-(2 ** 63) / 1e6)
  })

  it('refuses a span past Go’s bound of 2^63 nanoseconds, and a run of digits too long to be finite', () => {
    expect(() => parseDuration('2562048h')).toThrow(ErrInvalidDuration)
    expect(() => parseDuration('3000000h')).toThrow(ErrInvalidDuration)
    expect(() => parseDuration(`${'9'.repeat(400)}s`)).toThrow(ErrInvalidDuration)
  })

  it('reads a fraction too long to be finite', () => {
    expect(parseDuration(`0.${'1'.repeat(400)}h`)).toBe(399_999.999999)
  })

  it('reports the value and the grammar', () => {
    try {
      parseDuration('soon')
      expect.unreachable('parseDuration should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(ErrInvalidDuration)
      expect((error as ErrInvalidDuration).name).toBe('ErrInvalidDuration')
      expect((error as ErrInvalidDuration).code).toBe('ERR_INVALID_DURATION')
      expect((error as ErrInvalidDuration).message).toContain('Cannot parse duration "soon"')
      expect((error as ErrInvalidDuration).message).toContain('ns, us, µs, ms, s, m, h or d')
    }
  })

  it('gives up on a long run of digits without retrying at every digit', () => {
    const text = `${'9'.repeat(100_000)}x2s`
    const started = performance.now()

    expect(() => parseDuration(text)).toThrow(ErrInvalidDuration)
    expect(pattern.test(text)).toBe(false)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  // Duration text can arrive in a request a schema decodes, so its cost grows with its length and no faster.
  it('reads a long run of zeros after the point without slowing down', () => {
    const started = performance.now()

    expect(parseDuration(`1.${'0'.repeat(1_000_000)}1h`)).toBe(Hour)
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe('DURATION_PATTERN', () => {
  it.each(VALID)('admits %o', text => {
    expect(pattern.test(text)).toBe(true)
  })

  it.each(INVALID)('refuses %o', text => {
    expect(pattern.test(text)).toBe(false)
  })

  // A configured timeout or lifetime is never negative, though `parseDuration` reads a sign.
  it.each(['-5s', '+5s', '-0', '+0', '-1.5h'])('refuses the signed %o', text => {
    expect(pattern.test(text)).toBe(false)
    expect(() => parseDuration(text)).not.toThrow()
  })
})

// Go's own `durationTests`, plus days. The text is what an error message or a log line shows a reader.
const FORMATTED: ReadonlyArray<readonly [text: string, duration: number]> = [
  ['0s', 0],
  ['1ns', 1 * Nanosecond],
  ['1.1µs', 1.1 * Microsecond],
  ['2.2ms', 2.2 * Millisecond],
  ['3.3s', 3.3 * Second],
  ['4m5s', 4 * Minute + 5 * Second],
  ['4m5.001s', 4 * Minute + 5_001 * Millisecond],
  ['5h6m7.001s', 5 * Hour + 6 * Minute + 7_001 * Millisecond],
  ['8m0.000000001s', 8 * Minute + 1 * Nanosecond],
  ['1h0m0s', Hour],
  ['1m30s', 90 * Second],
  ['300ms', 0.1 * 3 * Second],
  ['1d1h0m0s', 25 * Hour],
  ['7d0h0m0s', 7 * Day],
  ['3d0h3m0.5s', 72 * Hour + 3 * Minute + 500 * Millisecond],
  ['365d0h0m0.0005s', 365 * Day + 500 * Microsecond],
  ['-1h30m0s', -1.5 * Hour],
  ['-1ns', -1 * Nanosecond],
]

describe('formatDuration', () => {
  it.each(FORMATTED)('writes %o', (text, d) => {
    expect(formatDuration(d)).toBe(text)
  })

  it.each(FORMATTED)('writes %o so that it reads back', (text, d) => {
    expect(nanoseconds(parseDuration(text))).toBe(nanoseconds(d))
  })

  it('rounds to the nanosecond', () => {
    expect(formatDuration(0.000_000_4)).toBe('0s')
    expect(formatDuration(0.000_000_6)).toBe('1ns')
    expect(formatDuration(999.999_999_9)).toBe('1s')
  })

  // It is the formatter of error messages, which must not throw on the bad value they describe.
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('writes %o as JavaScript does', value => {
    expect(formatDuration(value)).toBe(String(value))
  })
})

describe('duration', () => {
  it('reads text', () => {
    expect(duration('7d')).toBe(7 * Day)
    expect(duration('1h30m')).toBe(90 * Minute)
  })

  it('passes a number through, as milliseconds', () => {
    expect(duration(5_000)).toBe(5 * Second)
    expect(duration(-5)).toBe(-5)
    expect(duration(0)).toBe(0)
  })

  it.each(['soon', '', '5 hours'])('refuses the text %o', text => {
    expect(() => duration(text)).toThrow(ErrInvalidDuration)
  })

  // A third-party option handed `NaN` would read it as it pleases, often as "no limit at all".
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('refuses the number %o', value => {
    expect(() => duration(value)).toThrow('expected a finite number of milliseconds')
  })
})

describe('units', () => {
  // The constants are Go's, scaled to milliseconds: `5 * Second` is what a timer takes.
  it('count milliseconds', () => {
    expect([Nanosecond, Microsecond, Millisecond, Second, Minute, Hour, Day]).toEqual([
      1e-6, 1e-3, 1, 1_000, 60_000, 3_600_000, 86_400_000,
    ])
  })

  it('convert as Go converts', () => {
    expect(nanoseconds(-1_000 * Nanosecond)).toBe(-1_000)
    expect(nanoseconds(1 * Nanosecond)).toBe(1)
    expect(microseconds(-1_000 * Nanosecond)).toBe(-1)
    expect(microseconds(999 * Nanosecond)).toBe(0)
    expect(milliseconds(1_000_000 * Nanosecond)).toBe(1)
    expect(milliseconds(-1_999_999 * Nanosecond)).toBe(-1)
    expect(seconds(300 * Millisecond)).toBe(0.3)
    expect(minutes(-Minute)).toBe(-1)
    expect(minutes(3 * Microsecond)).toBeCloseTo(5e-8, 20)
    expect(hours(Hour)).toBe(1)
    expect(hours(36 * Nanosecond)).toBeCloseTo(1e-11, 25)
    expect(abs(-Minute)).toBe(Minute)
  })
})

describe('MAX_TIMER_DELAY', () => {
  it('is 2,147,483,647 ms', () => {
    expect(MAX_TIMER_DELAY).toBe(2_147_483_647)
  })

  // A delay past the bound is not refused by the runtime: the timer fires at once, so a caller must check first.
  it('is the longest delay a timer waits: one past it fires at once', async () => {
    const warnings: Error[] = []
    const onWarning = (warning: Error): void => {
      warnings.push(warning)
    }
    let fired = false
    const longest = setTimeout(() => {
      fired = true
    }, MAX_TIMER_DELAY)

    process.on('warning', onWarning)
    try {
      await new Promise(resolve => setTimeout(resolve, MAX_TIMER_DELAY + 1))
      // The warning is emitted on a later turn than the timer is armed.
      await new Promise(resolve => setImmediate(resolve))

      expect(fired).toBe(false)
      expect(warnings.map(warning => warning.name)).toEqual(['TimeoutOverflowWarning'])
    } finally {
      clearTimeout(longest)
      process.off('warning', onWarning)
    }
  })
})

describe('truncate', () => {
  // Go's `durationTruncateTests` that float64 can hold.
  it.each([
    [0, Second, 0],
    [Minute, -7 * Second, Minute],
    [Minute, 0, Minute],
    [Minute, Nanosecond, Minute],
    [Minute + 10 * Second, 10 * Second, Minute + 10 * Second],
    [2 * Minute + 10 * Second, Minute, 2 * Minute],
    [10 * Minute + 10 * Second, 3 * Minute, 9 * Minute],
    [Minute + 10 * Second, Minute + 10 * Second + Nanosecond, 0],
    [Minute + 10 * Second, Hour, 0],
    [-Minute, Second, -Minute],
    [-10 * Minute, 3 * Minute, -9 * Minute],
    [-10 * Minute, Hour, 0],
  ])('truncate(%d, %d) is %d', (d, m, want) => {
    expect(truncate(d, m)).toBe(want)
  })
})

describe('round', () => {
  // Go's `durationRoundTests` that float64 can hold: a halfway value goes away from zero.
  it.each([
    [0, Second, 0],
    [Minute, -11 * Second, Minute],
    [Minute, 0, Minute],
    [Minute, Nanosecond, Minute],
    [2 * Minute, Minute, 2 * Minute],
    [2 * Minute + 10 * Second, Minute, 2 * Minute],
    [2 * Minute + 30 * Second, Minute, 3 * Minute],
    [2 * Minute + 50 * Second, Minute, 3 * Minute],
    [-Minute, Nanosecond, -Minute],
    [-2 * Minute, Minute, -2 * Minute],
    [-2 * Minute - 10 * Second, Minute, -2 * Minute],
    [-2 * Minute - 30 * Second, Minute, -3 * Minute],
    [-2 * Minute - 50 * Second, Minute, -3 * Minute],
  ])('round(%d, %d) is %d', (d, m, want) => {
    expect(round(d, m)).toBe(want)
  })
})
