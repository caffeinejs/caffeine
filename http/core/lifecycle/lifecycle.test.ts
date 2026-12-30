import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { andThen, asError, assertHookName, callbackEntry, REQUEST_HOOK_NAMES } from './lifecycle.js'

interface Ctx {
  sent: boolean
}

function newCtx(): Ctx {
  return { sent: false }
}

describe('callbackEntry', () => {
  it('settles synchronously when done is called at once', () => {
    const err = new Error('denied')

    expect(callbackEntry<Ctx>((_ctx, done) => done())(newCtx())).toBe(undefined)
    expect(() => callbackEntry<Ctx>((_ctx, done) => done(err))(newCtx())).toThrow(err)
  })

  it('waits for done called later', async () => {
    let finish: ((err?: Error) => void) | undefined
    const entry = callbackEntry<Ctx>((_ctx, done) => {
      finish = done
    })

    let settled = false
    const result = Promise.resolve(entry(newCtx())).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    finish!()
    await result
    expect(settled).toBe(true)

    const err = new Error('late')
    const failing = callbackEntry<Ctx>((_ctx, done) => {
      finish = done
    })(newCtx())
    finish!(err)
    await expect(failing).rejects.toBe(err)
  })
})

describe('andThen', () => {
  it('hands a value on in the same tick and a thenable once it settles', async () => {
    expect(andThen(1, v => v + 1)).toBe(2)
    await expect(andThen(Promise.resolve(1), v => v + 1)).resolves.toBe(2)
  })
})

describe('assertHookName', () => {
  it('refuses a point that is not a hook, naming the ones that exist', () => {
    expect(() => assertHookName('preValidation', REQUEST_HOOK_NAMES, 'on a route')).toThrow(ErrConfiguration)
    expect(() => assertHookName('preValidation', REQUEST_HOOK_NAMES, 'on a route')).toThrow(
      'Use one of "onRequest", "onBeforeValidation", "onBeforeHandler", "onBeforeSerialization", "onSend", "onResponse", "onError", "onRequestAborted", "onRequestEnd"',
    )
  })
})

describe('asError', () => {
  const revoked = Proxy.revocable({}, {})
  revoked.revoke()
  const throwingFunction = Object.assign(() => undefined, {
    toString() {
      throw new Error('no')
    },
  })

  it.each([
    ['a null-prototype object', Object.create(null), 'object'],
    [
      'an object whose toString throws',
      {
        toString() {
          throw new Error('no')
        },
      },
      'object',
    ],
    [
      'an object whose Symbol.toPrimitive throws though its toString answers',
      {
        [Symbol.toPrimitive]() {
          throw new Error('no')
        },
        toString: () => 'boom',
      },
      'object',
    ],
    ['a revoked proxy', revoked.proxy, 'object'],
    ['a function whose toString throws', throwingFunction, 'function'],
  ])('names %s by its type', (_name, value: unknown, type) => {
    const err = asError(value)

    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe(`Cannot print the thrown ${type}: it has no string form`)
    expect(Object.hasOwn(err, 'cause')).toBe(false)
  })

  // A trap that throws on the check for an Error says nothing about the value's string form.
  it('prints a value whose prototype cannot be read by its string form', () => {
    const value = new Proxy(
      { toString: () => 'boom' },
      {
        getPrototypeOf() {
          throw new Error('no')
        },
      },
    )

    const err = asError(value)

    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe('boom')
  })

  it('returns an Error as the same instance', () => {
    const err = new Error('boom')

    expect(asError(err)).toBe(err)
  })

  it('wraps a string as the message of an Error', () => {
    const err = asError('boom')

    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe('boom')
    expect(Object.hasOwn(err, 'cause')).toBe(false)
  })
})
