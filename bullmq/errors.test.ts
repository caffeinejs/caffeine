import { describe, expect, it } from 'vitest'

import { ErrBullMQ, ErrBullMQConfiguration, ErrBullMQInvalidJobData, ErrBullMQUnknownJob } from './errors.js'

describe('errors', () => {
  it.each([
    [new ErrBullMQ('a', 'ERR_A'), 'ErrBullMQ', 'ERR_A'],
    [new ErrBullMQConfiguration('a'), 'ErrBullMQConfiguration', 'ERR_BULLMQ_CONFIGURATION'],
    [new ErrBullMQUnknownJob('emails', 'welcome'), 'ErrBullMQUnknownJob', 'ERR_BULLMQ_UNKNOWN_JOB'],
    [new ErrBullMQInvalidJobData('emails', 'welcome', []), 'ErrBullMQInvalidJobData', 'ERR_BULLMQ_INVALID_JOB_DATA'],
  ])('%s has a name and a code to match on, under one base class', (error, name, code) => {
    expect(error).toBeInstanceOf(ErrBullMQ)
    expect(error.name).toBe(name)
    expect(error.code).toBe(code)
  })

  it('keeps what caused a configuration error', () => {
    const cause = new Error('down')

    expect(new ErrBullMQConfiguration('a', { cause }).cause).toBe(cause)
  })

  it('keeps every issue of refused data', () => {
    const issues = [
      { path: 'user.id', message: 'expected a string' },
      { path: '', message: 'unknown key' },
    ]

    expect(new ErrBullMQInvalidJobData('emails', 'welcome', issues).issues).toBe(issues)
  })
})
