import { inspect } from 'node:util'

import { Day, type Duration, Hour, Minute, Second } from '@caffeinejs/std/duration'
import { Cron as Croner, scheduledJobs } from 'croner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type CronExpression, type CronOptions, everyCron, newCron } from './cron.js'
import { ErrScheduleConfiguration } from './errors.js'

const NOW = Date.UTC(2026, 11, 29, 10, 0)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
})

afterEach(() => {
  vi.useRealTimers()
})

function next(expression: CronExpression, options: CronOptions<any>, timezone = 'UTC'): string | null {
  return newCron('a', expression, options, timezone).nextRun()?.toISOString() ?? null
}

function refusal(expression: unknown, options: CronOptions<any> = {}): Error {
  let err: unknown
  try {
    newCron('a', expression as CronExpression, options, 'UTC')
  } catch (e) {
    err = e
  }

  expect(err).toBeInstanceOf(ErrScheduleConfiguration)
  expect(err).toMatchObject({ code: 'ERR_SCHEDULE_CONFIGURATION' })

  return err as Error
}

interface OptionCase {
  readonly title: string
  readonly expression: string
  readonly options: CronOptions<any>
  readonly base?: CronOptions<any>
  readonly with: string | null | 'refused'
  readonly without: string | 'refused'
}

describe('newCron options', () => {
  it.each<OptionCase>([
    {
      title: 'startAt',
      expression: '0 3 * * *',
      options: { startAt: '2027-01-05T00:00:00' },
      with: '2027-01-05T03:00:00.000Z',
      without: '2026-12-30T03:00:00.000Z',
    },
    {
      title: 'stopAt',
      expression: '0 3 * * *',
      options: { stopAt: '2026-12-30T03:00:00' },
      with: null,
      without: '2026-12-30T03:00:00.000Z',
    },
    {
      title: 'dayOffset',
      expression: '0 3 1 * *',
      options: { dayOffset: -1 },
      with: '2026-12-31T03:00:00.000Z',
      without: '2027-01-01T03:00:00.000Z',
    },
    {
      title: 'domAndDow',
      expression: '0 3 1 * MON',
      options: { domAndDow: true },
      with: '2027-02-01T03:00:00.000Z',
      without: '2027-01-01T03:00:00.000Z',
    },
    {
      title: 'utcOffset',
      expression: '0 3 * * *',
      options: { utcOffset: 120 },
      with: '2026-12-30T01:00:00.000Z',
      without: '2026-12-30T03:00:00.000Z',
    },
    {
      title: 'alternativeWeekdays',
      expression: '0 3 * * 2',
      options: { alternativeWeekdays: true },
      with: '2027-01-04T03:00:00.000Z',
      without: '2027-01-05T03:00:00.000Z',
    },
    {
      title: 'sloppyRanges',
      expression: '5/15 * * * *',
      options: { sloppyRanges: true },
      with: '2026-12-29T10:05:00.000Z',
      without: 'refused',
    },
    {
      title: 'fixedTimeRule',
      expression: '30 2,14 14 3 *',
      options: { fixedTimeRule: 'no-wildcard' },
      base: { timezone: 'America/New_York' },
      with: '2027-03-14T07:00:00.000Z',
      without: '2027-03-14T18:30:00.000Z',
    },
    {
      title: 'mode',
      expression: '0 3 * * *',
      options: { mode: '6-part' },
      with: 'refused',
      without: '2026-12-30T03:00:00.000Z',
    },
  ])('passes $title to croner', ({ expression, options, base, with: given, without }) => {
    for (const [settings, expected] of [
      [{ ...base, ...options }, given],
      [{ ...base }, without],
    ] as const) {
      if (expected === 'refused') {
        refusal(expression, settings)
      } else {
        expect(next(expression, settings)).toBe(expected)
      }
    }
  })

  it('runs a date in the past with allowPast', () => {
    const past = new Date(NOW - Hour)

    expect(next(past, { allowPast: true })).toBe(past.toISOString())
    expect(next(past, {})).toBeNull()
  })

  it('counts an interval, given as a duration, from startAt', () => {
    const job = newCron('a', '0 3 * * MON', { interval: 13 * Day, startAt: '2026-12-01T00:00:00' }, 'UTC')

    expect(job.nextRuns(3).map(date => date.toISOString())).toEqual([
      '2027-01-04T03:00:00.000Z',
      '2027-01-18T03:00:00.000Z',
      '2027-02-01T03:00:00.000Z',
    ])
  })

  it('prefers the timezone of the job over the one passed in', () => {
    expect(next('0 3 * * *', { timezone: 'America/New_York' }, 'Asia/Tokyo')).toBe('2026-12-30T08:00:00.000Z')
    expect(next('0 3 * * *', {}, 'Asia/Tokyo')).toBe('2026-12-29T18:00:00.000Z')
  })

  it('does not combine utcOffset with the timezone passed in', () => {
    expect(next('0 3 * * *', { utcOffset: 120 }, 'Asia/Tokyo')).toBe('2026-12-30T01:00:00.000Z')
  })

  it('takes an offset for a timezone', () => {
    expect(next('0 3 * * *', { timezone: '+02:00' })).toBe('2026-12-30T01:00:00.000Z')
  })

  it('reads an empty timezone as none, over the one passed in', () => {
    const local = new Croner('0 3 * * *').nextRun()!.toISOString()
    // Two timezones, so that one at least is not the timezone of this machine.
    const zones = ['Asia/Tokyo', 'America/New_York']

    expect(zones.map(zone => next('0 3 * * *', { timezone: '' }, zone))).toEqual([local, local])
  })

  it('names the job without adding it to the list croner keeps for the whole process', () => {
    const job = newCron('reports', '0 3 * * *', {})

    expect(job.name).toBe('reports')
    expect(scheduledJobs).toEqual([])
  })

  it('takes no option it leaves out from an object typed wider than the options', () => {
    const wider = { name: 'other', catch: true, kill: true, legacyMode: false, paused: false }

    const job = newCron('reports', '0 3 1 * MON', wider, 'UTC')

    expect(job.name).toBe('reports')
    expect(scheduledJobs).toEqual([])
    expect(job.options.catch).toBe(false)
    expect(job.isStopped()).toBe(false)
    // The Friday the month starts on: with `legacyMode: false`, the first of a month that is a Monday.
    expect(job.nextRun()?.toISOString()).toBe('2027-01-01T03:00:00.000Z')
  })

  it('keeps the lock options of the job from croner', () => {
    expect(newCron('a', '* * * * *', { lock: { hold: 1000 } }).options).not.toHaveProperty('lock')
  })

  it('does not let a job overlap itself unless told to', () => {
    expect(newCron('a', '0 3 * * *', {}).options.protect).toBe(true)
    expect(newCron('a', '0 3 * * *', { protect: false }).options.protect).toBe(false)
  })
})

describe('newCron refusals', () => {
  it('keeps what croner threw, which names the field and its value', () => {
    expect(refusal('61 * * * *').cause).toMatchObject({ field: 'minute', value: '61' })
  })

  it.each<[string, unknown, CronOptions<any>]>([
    ['an unknown timezone', '0 3 * * *', { timezone: 'Mars/Olympus' }],
    ['no expression', undefined, {}],
    ['a date that never exists', '0 0 30 2 *', {}],
    ['a date that never exists, with a stopAt to come', '0 0 30 2 *', { stopAt: '2027-06-01T00:00:00' }],
    ['an interval of 60 ms', '* * * * * *', { interval: 60 }],
    ['an interval of 1500 ms', '* * * * * *', { interval: 1500 }],
    ['an interval that is not a number', '* * * * * *', { interval: Number.NaN }],
    ['a negative interval', '* * * * * *', { interval: -Minute }],
  ])('refuses %s', (_, expression, options) => {
    refusal(expression, options)
  })

  it.each<[string, CronExpression, CronOptions<any>]>([
    ['a stopAt that has passed', '0 3 * * *', { stopAt: '2026-01-01T00:00:00' }],
    ['a year that has passed', '0 3 1 1 1 * 2020', {}],
    ['a year before startAt', '0 3 1 1 1 * 2020', { startAt: '2026-01-01T00:00:00' }],
    ['a date in the past', new Date(Date.UTC(2026, 0, 1)), {}],
  ])('accepts %s, with no next run', (_, expression, options) => {
    expect(next(expression, options)).toBeNull()
  })
})

describe('everyCron', () => {
  function every(interval: Duration, startAt?: Date, options: CronOptions<any> = {}) {
    const made = everyCron(interval, startAt)!

    return newCron('a', made.expression, { ...options, ...made.options }, 'UTC')
  }

  it.each([
    Second,
    7 * Second,
    30 * Second,
    90 * Second,
    Minute,
    5 * Minute,
    7 * Minute,
    45 * Minute,
    Hour,
    5 * Hour,
    12 * Hour,
    Day,
    2 * Day,
    14 * Day,
  ])('runs on every multiple of %d ms', interval => {
    const runs = every(interval)
      .nextRuns(50)
      .map(date => date.getTime())

    const first = (Math.floor(NOW / interval) + 1) * interval
    expect(runs).toEqual(Array.from({ length: 50 }, (_, i) => first + i * interval))
  })

  it.each([500, 1500, 0, -Minute, Number.NaN, Number.POSITIVE_INFINITY])('takes no interval of %d ms', interval => {
    expect(everyCron(interval)).toBeUndefined()
  })

  it.each([
    [7 * Minute, ['2026-12-29T10:03:00.000Z', '2026-12-29T10:10:00.000Z']],
    [5 * Minute, ['2026-12-29T10:05:00.000Z', '2026-12-29T10:10:00.000Z']],
  ])('starts an interval of %d ms at startAt', (interval, expected) => {
    const job = every(interval, new Date(Date.UTC(2026, 11, 29, 10, 3)))

    expect(job.nextRuns(2).map(date => date.toISOString())).toEqual(expected)
  })

  it('prints the interval of a job no expression can say', () => {
    expect(inspect(every(7 * Minute), { breakLength: Infinity })).toContain("interval: '7m0s'")
  })

  it('takes an interval no expression can say with a stopAt that has passed', () => {
    expect(every(7 * Minute, undefined, { stopAt: '2026-01-01T00:00:00' }).nextRun()).toBeNull()
  })
})

describe('newCron job', () => {
  it('prints the job without its context or the internals of croner', () => {
    const job = newCron('a', '0 3 * * *', { context: { token: 'secret' } }, 'UTC')

    expect(inspect(job, { breakLength: Infinity })).toBe(
      "CronJob { name: 'a', expression: '0 3 * * *', nextRun: 2026-12-30T03:00:00.000Z, running: false, busy: false }",
    )
  })

  it('prints the date of a job that runs once', () => {
    const job = newCron('a', new Date(NOW + Day), {}, 'UTC')

    expect(inspect(job, { breakLength: Infinity })).toBe(
      "CronJob { name: 'a', expression: 2026-12-30T10:00:00.000Z, nextRun: 2026-12-30T10:00:00.000Z, running: false, busy: false }",
    )
  })

  it('equals the same job made with croner, and not one of another expression', () => {
    const croner = (expression: string) => {
      const bare = new Croner(expression, { timezone: 'UTC', protect: true })
      bare.name = 'a'

      return bare
    }
    const job = newCron('a', '0 3 * * *', {}, 'UTC')

    expect(job).toEqual(croner('0 3 * * *'))
    expect(job).not.toEqual(croner('0 4 * * *'))
  })

  it('keeps the debug view of a job out of a copy of it and off the class of croner', () => {
    const copy = Object.assign({}, newCron('a', '0 3 * * *', {}, 'UTC'))

    expect(Object.getOwnPropertySymbols(copy)).toEqual([])

    const bare = new Croner('0 3 * * *')
    expect(inspect(bare)).toBe(inspect(bare, { customInspect: false }))
  })

  it('writes a job to JSON as croner does', () => {
    const options = { context: { region: 'eu' }, timezone: 'UTC', protect: true }
    const bare = new Croner('0 3 * * *', options)
    bare.name = 'a'

    expect(JSON.parse(JSON.stringify(newCron('a', '0 3 * * *', options)))).toEqual(JSON.parse(JSON.stringify(bare)))
  })

  it('prints a job by its name alone past the depth asked for', () => {
    const job = newCron('a', '0 3 * * *', {}, 'UTC')

    expect(inspect({ job }, { depth: 0 })).toBe('{ job: [CronJob] }')
    expect(inspect({ job }, { depth: 1 })).toContain("name: 'a'")
  })

  it('prints a job in color when the caller asks for it', () => {
    const job = newCron('a', '0 3 * * *', {}, 'UTC')

    expect(inspect(job, { colors: true })).toContain(inspect('0 3 * * *', { colors: true }))
  })
})
