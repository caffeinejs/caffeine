import { KiB, MiB } from '@caffeinejs/std/bytes'
import { Day, Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import type { ConstraintStrategy } from '../constraints/constraints.js'
import { ErrConfiguration } from '../error/common.js'
import { findMyWayMatcher } from '../matcher/find_my_way.js'
import { typeBoxSchemaCompiler } from '../validation/typebox.js'
import type { SchemaCompiler } from '../validation/validation.js'
import { resolveServerSettings } from './settings.js'

describe('resolveServerSettings', () => {
  it('defaults to the default matcher, no handler timeout, a 10 s plugin timeout, a 1 MiB body and TypeBox', () => {
    expect(resolveServerSettings({})).toEqual({
      handlerTimeout: undefined,
      pluginTimeout: 10 * Second,
      matcher: findMyWayMatcher,
      constraints: [],
      trustProxy: undefined,
      requestIDHeader: undefined,
      application: 'fetch application',
      bodyLimit: 1 * MiB,
      return503OnClosing: true,
      schemaCompiler: typeBoxSchemaCompiler,
    })
  })

  it('takes the constraint strategies as given', () => {
    const list: readonly ConstraintStrategy<unknown>[] = [flavor()]

    expect(resolveServerSettings({ constraints: list }).constraints).toBe(list)
  })

  it('leaves the optional Fetch host resolver out of shared engine settings', () => {
    expect(resolveServerSettings({ fetchWaitUntil: undefined })).not.toHaveProperty('fetchWaitUntil')
    expect(resolveServerSettings({ fetchWaitUntil: () => undefined })).not.toHaveProperty('fetchWaitUntil')
  })

  it.each<[string, () => unknown]>([
    ['null', () => null],
    ['a boolean', () => false],
    ['a number', () => 0],
    ['a string', () => 'private value'],
    ['an object', () => ({ token: 'private value' })],
    ['an array', () => ['private value']],
    ['a promise', () => Promise.reject(new Error('private value'))],
  ])('names %s passed as the Fetch host resolver', (kind, value) => {
    const fetchWaitUntil = value()
    const resolve = () => resolveServerSettings({ fetchWaitUntil })

    expect(resolve).toThrow(ErrConfiguration)
    expect(resolve).toThrow(`Cannot set fetchWaitUntil: expected a function, received ${kind}`)
    expect(resolve).toThrow('Pass a function that returns the host binding or undefined')
    expect(resolve).not.toThrow(/private value/)
  })

  it.each<[string, unknown]>([
    ['a string', 'x'],
    ['an object with a name alone', [{ name: 'x' }]],
  ])('refuses %s as the constraint strategies', (_what, constraints) => {
    const resolve = () => resolveServerSettings({ constraints })

    expect(resolve).toThrow(ErrConfiguration)
    expect(resolve).toThrow('Cannot use the constraints setting: it must be an array of constraint strategies')
  })

  it('refuses two constraint strategies of one name', () => {
    const resolve = () => resolveServerSettings({ constraints: [flavor(), flavor()] })

    expect(resolve).toThrow(ErrConfiguration)
    expect(resolve).toThrow('Cannot use the constraints setting: two strategies are named "flavor"')
  })

  it('takes a body limit in bytes', () => {
    expect(resolveServerSettings({ bodyLimit: 10 * KiB }).bodyLimit).toBe(10 * KiB)
  })

  // No magic value: 0 does not mean "no limit", and text is read by configuration, never here.
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1mb'])('refuses a body limit of %o', bodyLimit => {
    expect(() => resolveServerSettings({ bodyLimit })).toThrow(
      `Cannot set bodyLimit to "${String(bodyLimit)}": it must be a whole number of bytes above 0`,
    )
  })

  it('keeps return503OnClosing false', () => {
    expect(resolveServerSettings({ return503OnClosing: false }).return503OnClosing).toBe(false)
  })

  it('refuses a return503OnClosing that is not a boolean', () => {
    let failure: unknown
    try {
      resolveServerSettings({ return503OnClosing: 'false' })
    } catch (err) {
      failure = err
    }

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })

  it('takes a schema compiler of its own', () => {
    const compiler: SchemaCompiler = { validator: typeBoxSchemaCompiler.validator, serializer: () => () => '' }

    expect(resolveServerSettings({ schemaCompiler: compiler }).schemaCompiler).toBe(compiler)
  })

  it.each([{}, { validator() {} }, 'typebox'])('refuses a schema compiler without both functions: %o', compiler => {
    expect(() => resolveServerSettings({ schemaCompiler: compiler })).toThrow(
      'Cannot use the schemaCompiler setting: it must have validator and serializer functions',
    )
  })

  // A section it does not know would otherwise be dropped without a word.
  it('refuses a section it does not know', () => {
    const resolve = () => resolveServerSettings({ factory: { bodyLimit: 1 } })

    expect(resolve).toThrow(ErrConfiguration)
    expect(resolve).toThrow('Cannot build the server: "factory" is not a setting of the fetch application')
  })

  // No magic value: 0 does not mean "no limit", and a limit that cannot elapse is not one.
  // 30 days is past what a timer can wait: it would fire at once.
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '30s', 30 * Day])('refuses a handlerTimeout of %s', value => {
    expect(() => resolveServerSettings({ handlerTimeout: value })).toThrow(
      `Cannot set handlerTimeout to "${String(value)}"`,
    )
  })

  it('takes 0 as no limit for pluginTimeout', () => {
    expect(resolveServerSettings({ pluginTimeout: 0 }).pluginTimeout).toBe(0)
  })

  it('takes a fraction of a millisecond for pluginTimeout', () => {
    expect(resolveServerSettings({ pluginTimeout: 1.5 }).pluginTimeout).toBe(1.5)
  })

  // A limit that cannot elapse is not one: past what a timer can wait, it would fire at once.
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '30s', '30000', null, true, 30 * Day])(
    'refuses a pluginTimeout of %s',
    value => {
      expect(() => resolveServerSettings({ pluginTimeout: value })).toThrow(ErrConfiguration)
    },
  )

  // A trailing slash never makes another route, and paths are case-sensitive: the router takes no flags, and the
  // setting that carried them fails rather than being dropped without a word.
  it('refuses router, which is not a setting', () => {
    let err: unknown
    try {
      resolveServerSettings({ router: { ignoreTrailingSlash: true } })
    } catch (caught) {
      err = caught
    }

    expect(err).toBeInstanceOf(ErrConfiguration)
    expect((err as Error).message.split('\n')[0]).toBe(
      'Cannot build the server: "router" is not a setting of the fetch application',
    )
  })

  it('refuses a matcher that is not a function', () => {
    expect(() => resolveServerSettings({ matcher: 'find-my-way' })).toThrow(
      'Cannot use the matcher setting: it must be a function, got string',
    )
  })

  it('trusts any peer under trustProxy: true', () => {
    expect(resolveServerSettings({ trustProxy: true }).trustProxy?.(undefined)).toBe(true)
  })

  // The fetch runtime gives no peer address, so a list could never match.
  it('refuses a trustProxy list on the fetch application', () => {
    expect(() => resolveServerSettings({ trustProxy: 'loopback' })).toThrow(
      'Cannot set trustProxy to a list of addresses on the fetch application',
    )
  })

  it('refuses a trustProxy hop count', () => {
    expect(() => resolveServerSettings({ trustProxy: 1 })).toThrow('a hop count cannot tell a proxy from a client')
  })

  // The fetch application cannot name proxies by address, so the refusal offers true or the Node application instead.
  it('refuses a hop count on the fetch application, offering true or the Node application', () => {
    let message = ''
    try {
      resolveServerSettings({ trustProxy: 1 })
    } catch (err) {
      message = (err as Error).message
    }

    expect(message).toContain('Write trustProxy: true when only trusted proxies can reach the application')
    expect(message.includes("Name the proxy's addresses")).toBe(false)
  })

  // A list is refused there, so the refusal of any other value offers only what the fetch application takes.
  it('refuses a trustProxy of another type on the fetch application, offering only a boolean', () => {
    let message = ''
    try {
      resolveServerSettings({ trustProxy: {} })
    } catch (err) {
      message = (err as Error).message
    }

    expect(message.split('\n')[0]).toBe('Cannot set trustProxy to "[object Object]": it must be true or false')
    expect(message).toContain('Write trustProxy: true when only trusted proxies can reach the application')
    expect(message.includes('a list such as')).toBe(false)
  })

  it('reads requestIDHeader lower-cased', () => {
    expect(resolveServerSettings({ requestIDHeader: 'X-Request-ID' }).requestIDHeader).toBe('x-request-id')
  })

  it.each(['', 'x y', 5])('refuses a requestIDHeader of %j', value => {
    expect(() => resolveServerSettings({ requestIDHeader: value })).toThrow(
      `Cannot set requestIDHeader to "${String(value)}": it is not a header name`,
    )
  })

  it('refuses listen on the fetch application and names the Node entry', () => {
    const resolve = () => resolveServerSettings({ listen: { port: 3000 } })

    expect(resolve).toThrow('"listen" is not a setting of the fetch application')
    expect(resolve).toThrow('"@caffeinejs/http-node"')
    expect(resolve).toThrow('"@caffeinejs/http-bun"')
  })

  it('refuses http2 with no adapter, pointing at both adapters', () => {
    let failure: unknown
    try {
      resolveServerSettings({ http2: true })
    } catch (err) {
      failure = err
    }

    expect((failure as Error | undefined)?.message).toBe(
      'Cannot build the server: "http2" is not a setting of the fetch application\nPossible Solutions:\n' +
        '  - Pass adapter: node() from "@caffeinejs/http-node" or adapter: bun() from "@caffeinejs/http-bun" to ' +
        'createWebApplication() to serve HTTP/2\n' +
        '  - Return only handlerTimeout, pluginTimeout, matcher, constraints, trustProxy, requestIDHeader, bodyLimit, return503OnClosing, schemaCompiler, ' +
        'fetchWaitUntil from ".server(...)"',
    )
  })

  it('lists every setting the application takes when refusing an unknown one', () => {
    expect(() => resolveServerSettings({ port: 3000 })).toThrow(
      'Return only handlerTimeout, pluginTimeout, matcher, constraints, trustProxy, requestIDHeader, bodyLimit, return503OnClosing, schemaCompiler, fetchWaitUntil from ".server(...)"',
    )
  })
})

function flavor(): ConstraintStrategy<unknown> {
  return {
    name: 'flavor',
    storage: () => ({ get: () => null, set: () => undefined }),
    deriveConstraint: req => req.header('x-flavor'),
  }
}
