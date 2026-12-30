import { describe, it, expect } from 'vitest'

import { isPlainFunction } from './plain_function.js'

describe('isPlainFunction', () => {
  abstract class Abstract {}

  it.each<[string, unknown]>([
    ['an arrow function', () => undefined],
    ['an async function', async () => undefined],
    [
      'a function expression',
      function () {
        return undefined
      },
    ],
    ['a method', { method() {} }.method],
  ])('takes %s for a function', (_, value) => {
    expect(isPlainFunction(value)).toBe(true)
  })

  it.each<[string, unknown]>([
    ['a class', class {}],
    ['an abstract class', Abstract],
    [
      'a frozen function',
      Object.freeze(function () {
        return undefined
      }),
    ],
    ['a string', 'key'],
    ['a symbol', Symbol('key')],
    ['an object', {}],
    ['undefined', undefined],
  ])('does not take %s for a function', (_, value) => {
    expect(isPlainFunction(value)).toBe(false)
  })
})
