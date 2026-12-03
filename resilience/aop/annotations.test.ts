import { ErrInvalidDecorator } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { ErrInvalidOption } from '../errors.js'
import { Bulkhead, CircuitBreaker, Fallback, RateLimiter, Resilient, Retry, TimeLimiter } from './annotations.js'

function firstLine(apply: () => unknown): string {
  try {
    apply()
  } catch (error) {
    expect(error).toBeInstanceOf(ErrInvalidOption)
    return (error as Error).message.split('\n')[0]!
  }
  throw new Error('expected the annotation to throw')
}

// A blank name can never match a definition: it fails where it is written, before the class is even defined.
describe('resilience annotations', () => {
  it.each([
    ['Resilient', () => Resilient('')],
    ['Retry', () => Retry('')],
    ['CircuitBreaker', () => CircuitBreaker('')],
    ['TimeLimiter', () => TimeLimiter('')],
    ['Bulkhead', () => Bulkhead('')],
    ['RateLimiter', () => RateLimiter('')],
  ])('refuses an empty name on @%s, quoting what it got', (decorator, apply) => {
    expect(firstLine(apply)).toBe(
      `Cannot apply @${decorator}: the preset name must be a non-empty string or false, got ""`,
    )
  })

  // Called from plain JavaScript, or through a cast, a decorator can get anything; the message names its kind.
  it.each([
    ['a number', 42],
    ['a bigint', 1n],
    ['an object', {}],
    ['undefined', undefined],
  ])('refuses %s as a name, saying what it got', (shown, name) => {
    expect(firstLine(() => Retry(name as never))).toBe(
      `Cannot apply @Retry: the preset name must be a non-empty string or false, got ${shown}`,
    )
  })

  it.each([
    ['an empty string', '', '""'],
    ['a number', 42, 'a number'],
    ['a bigint', 1n, 'a bigint'],
  ])('refuses %s as the @Fallback method, saying what it got', (_, method, shown) => {
    expect(firstLine(() => Fallback(method as never))).toBe(
      `Cannot apply @Fallback: the method must be a non-empty string or a symbol, got ${shown}`,
    )
  })

  type MethodDecorator = (target: Function, context: ClassMethodDecoratorContext) => void

  const annotations: [string, () => unknown][] = [
    ['Resilient', () => Resilient('inventory')],
    ['Retry', () => Retry('inventory')],
    ['CircuitBreaker', () => CircuitBreaker('inventory')],
    ['TimeLimiter', () => TimeLimiter('inventory')],
    ['Bulkhead', () => Bulkhead('inventory')],
    ['RateLimiter', () => RateLimiter('inventory')],
    ['Fallback', () => Fallback('recover')],
  ]

  // No container builds a static method, so nothing would weave it: refused rather than silently ignored. The cast
  // leaves only the check made when the class is defined, since the types refuse it too.
  it.each(annotations)('refuses @%s on a static method when the class is defined', (_, make) => {
    const apply = make() as MethodDecorator
    const define = () => {
      class Loader {
        @apply
        static async load(): Promise<string> {
          return 'ok'
        }
      }
      return Loader
    }

    expect(define).toThrow(ErrInvalidDecorator)
    expect(define).toThrow('Cannot apply an annotation to static method "load": it only applies to instance members')
  })

  // A #-private method is called by name inside its class, never through a property, so nothing would weave it.
  it.each(annotations)('refuses @%s on a #-private method when the class is defined', (_, make) => {
    const apply = make() as MethodDecorator
    const define = () => {
      class Loader {
        @apply
        async #load(): Promise<string> {
          return 'ok'
        }

        async load(): Promise<string> {
          return this.#load()
        }
      }
      return Loader
    }

    expect(define).toThrow(ErrInvalidDecorator)
    expect(define).toThrow('Cannot apply an annotation to private method "#load": it only applies to public members')
  })
})
