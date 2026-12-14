import { Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { resolveCall, resolveOptions, type ResolvedRetry } from './_options.js'
import type { ForwardOptions, ProxyOptions } from './options.js'

const A = 'https://a.internal'
const B = 'https://b.internal'

// What a caller gets wrong, which the types cannot always stop: every table row is a developer's mistake.
const wrong = (value: unknown): never => value as never

describe('resolveOptions', () => {
  it.each<[string, () => unknown]>([
    ['options that are not an object', () => resolveOptions(wrong(null))],
    ['an unknown option', () => resolveOptions(wrong({ upstream: A, timout: Second }))],
    ['no upstream', () => resolveOptions(wrong({}))],
    ['an empty list of upstreams', () => resolveOptions({ upstream: [] })],
    ['an upstream that is not text', () => resolveOptions(wrong({ upstream: 42 }))],
    ['an upstream with no scheme', () => resolveOptions({ upstream: 'billing.internal' })],
    ['an upstream that is not http', () => resolveOptions({ upstream: 'ftp://billing.internal' })],
    ['an upstream with credentials', () => resolveOptions({ upstream: 'https://user:pass@billing.internal' })],
    ['an upstream with a query', () => resolveOptions({ upstream: `${A}/v2?a=1` })],
    ['an upstream with a dot segment', () => resolveOptions({ upstream: `${A}/v2/%2e%2e/x` })],
    ['an upstream listed twice', () => resolveOptions({ upstream: [A, A] })],
    ['an upstream listed twice with a trailing slash', () => resolveOptions({ upstream: [`${A}/v2`, `${A}/v2/`] })],
    ['a pick that is not a function', () => resolveOptions(wrong({ upstream: A, pick: 'first' }))],
    ['a transport that is not an object', () => resolveOptions(wrong({ upstream: A, transport: 'http' }))],
    ['a transport with no send', () => resolveOptions(wrong({ upstream: A, transport: { close: async () => {} } }))],
    ['a transport whose send is not a function', () => resolveOptions(wrong({ upstream: A, transport: { send: 1 } }))],
    ['a timeout of 0', () => resolveOptions({ upstream: A, timeout: 0 })],
    ['a negative timeout', () => resolveOptions({ upstream: A, timeout: -Second })],
    ['a timeout that is NaN', () => resolveOptions({ upstream: A, timeout: NaN })],
    ['a timeout no timer can wait out', () => resolveOptions({ upstream: A, timeout: 2 ** 31 })],
    ['a timeout that is text', () => resolveOptions(wrong({ upstream: A, timeout: '30s' }))],
    ['an idleTimeout of 0', () => resolveOptions({ upstream: A, idleTimeout: 0 })],
    ['an idleTimeout that is true', () => resolveOptions(wrong({ upstream: A, idleTimeout: true }))],
    ['a forwarded mode that is unknown', () => resolveOptions(wrong({ upstream: A, forwarded: 'merge' }))],
    ['a forwarded that is true', () => resolveOptions(wrong({ upstream: A, forwarded: true }))],
    ['a via with a space', () => resolveOptions({ upstream: A, via: 'my proxy' })],
    ['an empty via', () => resolveOptions({ upstream: A, via: '' })],
    ['a via that is true', () => resolveOptions(wrong({ upstream: A, via: true }))],
    ['a preserveHost that is text', () => resolveOptions(wrong({ upstream: A, preserveHost: 'yes' }))],
    [
      'a rewriteRequestHeaders that is not a function',
      () => resolveOptions(wrong({ upstream: A, rewriteRequestHeaders: {} })),
    ],
    ['a rewriteResponse that is not a function', () => resolveOptions(wrong({ upstream: A, rewriteResponse: 'x' }))],
    ['a retry that is not an object', () => resolveOptions(wrong({ upstream: A, retry: 3 }))],
    ['a retry that is false', () => resolveOptions(wrong({ upstream: A, retry: false }))],
    ['an unknown retry option', () => resolveOptions({ upstream: A, retry: wrong({ attempts: 2 }) })],
    ['a maxAttempts of 0', () => resolveOptions({ upstream: A, retry: { maxAttempts: 0 } })],
    ['a maxAttempts that is not whole', () => resolveOptions({ upstream: A, retry: { maxAttempts: 1.5 } })],
    ['a negative maxAttempts', () => resolveOptions({ upstream: A, retry: { maxAttempts: -1 } })],
    ['a maxAttempts that is NaN', () => resolveOptions({ upstream: A, retry: { maxAttempts: NaN } })],
    ['retry methods that are not a list', () => resolveOptions({ upstream: A, retry: wrong({ methods: 'GET' }) })],
    ['a retry method that is not text', () => resolveOptions({ upstream: A, retry: wrong({ methods: [1] }) })],
    ['a retry method that is not a token', () => resolveOptions({ upstream: A, retry: { methods: ['GET POST'] } })],
    ['an empty retry method', () => resolveOptions({ upstream: A, retry: { methods: [''] } })],
    [
      'POST as a retry method, which may act twice',
      () => resolveOptions({ upstream: A, retry: { methods: ['POST'] } }),
    ],
    ['PATCH as a retry method, in any case', () => resolveOptions({ upstream: A, retry: { methods: ['patch'] } })],
    [
      'a retry method nothing says is idempotent',
      () => resolveOptions({ upstream: A, retry: { methods: ['REPORT'] } }),
    ],
    ['CONNECT as a retry method', () => resolveOptions({ upstream: A, retry: { methods: ['CONNECT'] } })],
    ['retry statuses that are not a list', () => resolveOptions({ upstream: A, retry: wrong({ statuses: 503 }) })],
    ['a retry status below 200', () => resolveOptions({ upstream: A, retry: { statuses: [199] } })],
    ['a retry status above 599', () => resolveOptions({ upstream: A, retry: { statuses: [600] } })],
    ['a retry status that is not whole', () => resolveOptions({ upstream: A, retry: { statuses: [503.5] } })],
    ['a negative backoff', () => resolveOptions({ upstream: A, retry: { backoff: -1 } })],
    ['a backoff that is NaN', () => resolveOptions({ upstream: A, retry: { backoff: NaN } })],
    ['a maxDelay of 0', () => resolveOptions({ upstream: A, retry: { maxDelay: 0 } })],
    ['a negative maxDelay', () => resolveOptions({ upstream: A, retry: { maxDelay: -Second } })],
  ])('refuses %s', (_name, resolve) => {
    expect(resolve).toThrow(ErrConfiguration)
  })

  it('gives each option its default', () => {
    const { transport, ...resolved } = resolveOptions({ upstream: A })

    expect(resolved).toStrictEqual({
      upstreams: [{ text: A, origin: A, basePath: '' }],
      ownsTransport: true,
      timeout: 30 * Second,
      idleTimeout: 5 * Minute,
      retry: undefined,
      forwarded: 'replace',
      via: 'caffeine',
      preserveHost: false,
      pick: undefined,
      rewriteRequestHeaders: undefined,
      rewriteResponse: undefined,
    })
    expect(typeof transport.send).toBe('function')
  })

  it('gives each retry setting its default once retry is set', () => {
    const { retry } = resolveOptions({ upstream: A, retry: {} })

    expect(retry).toStrictEqual({
      maxAttempts: 3,
      methods: new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'QUERY']),
      statuses: new Set([502, 503, 504]),
      backoff: 100 * Millisecond,
      maxDelay: 5 * Second,
    } satisfies ResolvedRetry)
  })

  it('keeps what is given, and reads a list of upstreams in order', () => {
    const pick: ProxyOptions['pick'] = (_ctx, upstreams) => upstreams[0]!
    const rewriteRequestHeaders: ProxyOptions['rewriteRequestHeaders'] = headers => headers
    const rewriteResponse: ProxyOptions['rewriteResponse'] = response => response
    const transport = { send: async () => ({ status: 200, headers: {}, body: null }) }

    const resolved = resolveOptions({
      upstream: [`${A}/v2/`, B],
      pick,
      transport,
      timeout: 10 * Second,
      idleTimeout: false,
      forwarded: false,
      via: false,
      preserveHost: true,
      rewriteRequestHeaders,
      rewriteResponse,
      retry: {
        maxAttempts: 2,
        methods: ['get', 'put'],
        statuses: [429],
        backoff: 0,
        maxDelay: Minute,
      },
    })

    expect(resolved).toStrictEqual({
      upstreams: [
        { text: `${A}/v2/`, origin: A, basePath: '/v2' },
        { text: B, origin: B, basePath: '' },
      ],
      pick,
      transport,
      ownsTransport: false,
      timeout: 10 * Second,
      idleTimeout: false,
      forwarded: false,
      via: false,
      preserveHost: true,
      rewriteRequestHeaders,
      rewriteResponse,
      retry: {
        maxAttempts: 2,
        methods: new Set(['GET', 'PUT']),
        statuses: new Set([429]),
        backoff: 0,
        maxDelay: Minute,
      },
    })
  })

  it('takes an upstream on another path or port as a different one', () => {
    expect(resolveOptions({ upstream: [`${A}/v1`, `${A}/v2`, `${A}:8443/v1`] }).upstreams).toHaveLength(3)
  })
})

describe('resolveCall', () => {
  const base = resolveOptions({ upstream: A, timeout: 10 * Second, retry: { maxAttempts: 4, backoff: Second } })

  it.each<[string, ForwardOptions]>([
    ['an unknown option', wrong({ pathh: '/x' })],
    ['options that are not an object', wrong(null)],
    ['a timeout of 0', { timeout: 0 }],
    ['a negative timeout', { timeout: -1 }],
    ['a timeout that is NaN', { timeout: NaN }],
    ['a method that is not a token', { method: 'GET X' }],
    ['an empty method', { method: '' }],
    ['the method CONNECT', { method: 'CONNECT' }],
    // Node sends a method upper-cased, so a lower-case one would open the tunnel.
    ['the method connect', { method: 'connect' }],
    ['a rewriteResponse that is not a function', wrong({ rewriteResponse: 'x' })],
    ['a retry that is not an object', wrong({ retry: true })],
    ['a retry with a maxAttempts of 0', { retry: { maxAttempts: 0 } }],
    ['a retry with an unknown option', { retry: wrong({ attempts: 2 }) }],
    ['a retry with a status of 700', { retry: { statuses: [700] } }],
    ['a retry with a method that is not a token', { retry: { methods: ['G T'] } }],
  ])('refuses a call with %s', (_name, call) => {
    expect(() => resolveCall(base, call)).toThrow(ErrConfiguration)
  })

  it('carries the proxy timeout and retry when the call gives neither', () => {
    expect(resolveCall(base, {})).toEqual({ timeout: 10 * Second, retry: base.retry })
    expect(resolveCall(base, { headers: undefined, path: undefined })).toEqual({
      timeout: 10 * Second,
      retry: base.retry,
    })
  })

  it('keeps a body of null, which sends none', () => {
    expect(resolveCall(base, { body: null })).toEqual({ body: null, timeout: 10 * Second, retry: base.retry })
  })

  it('upper-cases the method and the retry methods, so that both are told apart as the upstream reads them', () => {
    const call = resolveCall(base, { method: 'head', retry: { methods: ['head', 'PUT'] } })

    expect(call.method).toBe('HEAD')
    expect(call.retry?.methods).toEqual(new Set(['HEAD', 'PUT']))
  })

  it('takes every idempotent method as a retry method', () => {
    const methods = ['GET', 'HEAD', 'OPTIONS', 'TRACE', 'QUERY', 'PUT', 'DELETE']

    expect(resolveCall(base, { retry: { methods } }).retry?.methods).toEqual(new Set(methods))
  })

  it('refuses a method that may act twice as a retry method of a call', () => {
    expect(() => resolveCall(base, { retry: { methods: ['POST'] } })).toThrow(ErrConfiguration)
  })

  it('takes the call timeout over the proxy', () => {
    expect(resolveCall(base, { timeout: Second }).timeout).toBe(Second)
  })

  it('takes the call retry over the proxy as a whole', () => {
    expect(resolveCall(base, { retry: { statuses: [503] } }).retry).toStrictEqual({
      maxAttempts: 3,
      methods: new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'QUERY']),
      statuses: new Set([503]),
      backoff: 100 * Millisecond,
      maxDelay: 5 * Second,
    })
  })

  it('turns the proxy retry off with retry: false', () => {
    expect(resolveCall(base, { retry: false })).toEqual({ timeout: 10 * Second, retry: undefined })
  })

  it('turns retries on for one call when the proxy has none', () => {
    const plain = resolveOptions({ upstream: A })

    expect(resolveCall(plain, {}).retry).toBe(undefined)
    expect(resolveCall(plain, { retry: {} }).retry?.maxAttempts).toBe(3)
  })

  it('passes the rest of the call through as given', () => {
    const rewriteResponse: ForwardOptions['rewriteResponse'] = response => response
    const headers = { 'x-a': '1', 'x-b': undefined }

    expect(resolveCall(base, { path: ['v2', 'a'], query: 'a=1', headers, rewriteResponse })).toEqual({
      path: ['v2', 'a'],
      query: 'a=1',
      headers,
      rewriteResponse,
      timeout: 10 * Second,
      retry: base.retry,
    })
  })
})
