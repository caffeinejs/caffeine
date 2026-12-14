import { validateSchema } from '@caffeinejs/application/schema'
import { MiB } from '@caffeinejs/std/bytes'
import { Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { ProxyConfigSchema } from './proxy.js'

describe('ProxyConfigSchema', () => {
  it('reads every duration and size from text', () => {
    const result = validateSchema(
      ProxyConfigSchema,
      {
        upstream: ['https://a.internal', 'https://b.internal'],
        prefix: '/billing',
        stripPrefix: false,
        methods: ['GET', 'POST'],
        bodyLimit: '10mb',
        timeout: '10s',
        idleTimeout: '1m',
        retry: { maxAttempts: 2, methods: ['GET'], statuses: [503], backoff: '250ms', maxDelay: '2s' },
        forwarded: 'append',
        via: 'edge',
        preserveHost: true,
      },
      { decode: true },
    )

    expect(result).toEqual({
      ok: true,
      value: {
        upstream: ['https://a.internal', 'https://b.internal'],
        prefix: '/billing',
        stripPrefix: false,
        methods: ['GET', 'POST'],
        bodyLimit: 10 * MiB,
        timeout: 10 * Second,
        idleTimeout: 1 * Minute,
        retry: { maxAttempts: 2, methods: ['GET'], statuses: [503], backoff: 250 * Millisecond, maxDelay: 2 * Second },
        forwarded: 'append',
        via: 'edge',
        preserveHost: true,
      },
    })
  })

  it('refuses a forwarded mode it does not know, and a bare number for a duration', () => {
    expect(validateSchema(ProxyConfigSchema, { forwarded: 'strip' }).ok).toBe(false)
    expect(validateSchema(ProxyConfigSchema, { timeout: 30 }).ok).toBe(false)
  })
})
