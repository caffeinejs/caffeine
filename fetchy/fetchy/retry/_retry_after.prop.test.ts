import { Second } from '@caffeinejs/std/duration'
import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { rateLimitReset, retryAfter } from './_retry_after.js'

const D = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number): string => String(n).padStart(2, '0')
const hms = (d: Date): string => `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
const rfc850 = (d: Date): string =>
  `${D[d.getUTCDay()]}, ${pad(d.getUTCDate())}-${M[d.getUTCMonth()]}-${pad(d.getUTCFullYear() % 100)} ${hms(d)} GMT`
const asctime = (d: Date): string =>
  `${D[d.getUTCDay()].slice(0, 3)} ${M[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${hms(d)} ${d.getUTCFullYear()}`

const seconds = (min: number, max: number): fc.Arbitrary<number> =>
  fc.integer({ min: Math.ceil(min / 1000), max: Math.floor(max / 1000) }).map(s => s * 1000)
const now = seconds(Date.UTC(1990, 0, 1), Date.UTC(2090, 0, 1))
const epoch = seconds(0, Date.UTC(2100, 0, 1))

describe('retryAfter (property)', () => {
  // A server that writes its wait as a date in any of the three HTTP forms must be obeyed, never retried early.
  it.prop([now, epoch])('reads an IMF-fixdate as the time left until it', (n, t) => {
    expect(retryAfter(new Date(t).toUTCString(), n)).toBe(Math.max(0, t - n))
  })

  it.prop([now, fc.integer({ min: -49 * 365 * 86400, max: 49 * 365 * 86400 })])(
    'reads an RFC 850 date as the time left until it, within 49 years of now',
    (n, offset) => {
      const t = n + offset * Second

      expect(retryAfter(rfc850(new Date(t)), n)).toBe(Math.max(0, t - n))
    },
  )

  it.prop([now, epoch])('reads an asctime date as the time left until it', (n, t) => {
    expect(retryAfter(asctime(new Date(t)), n)).toBe(Math.max(0, t - n))
  })

  it.prop([now, fc.nat({ max: 1_000_000 })])('reads delta-seconds, whitespace around them ignored', (n, s) => {
    expect(retryAfter(` ${s} `, n)).toBe(s * Second)
  })

  // A malformed header must not turn into a negative or NaN wait that a sleep would treat as no wait.
  it.prop([fc.string(), now])('gives no wait, or a wait that is not negative, for any text', (value, n) => {
    const r = retryAfter(value, n)

    expect(r === undefined || (!Number.isNaN(r) && r >= 0)).toBe(true)
  })
})

describe('rateLimitReset (property)', () => {
  it.prop([fc.nat({ max: 5_000_000_000 }), now])(
    'reads Unix seconds as the wait until then, never negative',
    (s, n) => {
      expect(rateLimitReset(String(s), n)).toBe(Math.max(0, s * Second - n))
    },
  )

  it.prop([fc.string(), now])('gives no value for anything but digits', (value, n) => {
    fc.pre(!/^\s*\d+\s*$/.test(value))
    expect(rateLimitReset(value, n)).toBeUndefined()
  })
})
