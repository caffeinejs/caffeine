import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { ErrPipelineSealed } from './errors.js'
import type { MiddlewarePath } from './middleware.js'
import { UseList, useEntry } from './use_list.js'

const noop = (): void => undefined

/** The first line of what `run` throws. */
function refusal(run: () => unknown): string {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(ErrConfiguration)
    return (err as Error).message.split('\n')[0]!
  }

  throw new Error('expected a throw')
}

describe('useEntry', () => {
  const at = (path: MiddlewarePath) => () => useEntry(path, noop, undefined, false)

  // A middleware path is a literal prefix: route syntax in it could never match, and the middleware would be skipped
  // without a word, a guard included.
  // A request path never holds "?" or "#" once its query and fragment are off: such a prefix could never match either.
  it.each(['*', '/a/:x', '/a/*', '/a(b)', '/a?b', '/a#b'])('refuses %j, which is not a literal prefix', path => {
    expect(refusal(at(path))).toBe(`Cannot add middleware at "${path}": a middleware path is a literal prefix`)
  })

  // An empty list covers no request: refused rather than a middleware that never runs.
  it('refuses an empty list of paths', () => {
    expect(refusal(at([]))).toBe('Cannot add middleware at []: the list of paths is empty')
  })

  // The paths are checked at the call: a list the caller empties afterwards must not slip past that check.
  it('keeps the paths it checked when the caller changes its list afterwards', () => {
    const paths = ['/a']
    const entry = useEntry(paths, noop, undefined, false)
    paths.length = 0

    expect(entry.path).toEqual(['/a'])
  })

  it('refuses useFn given something that is not a function', () => {
    expect(refusal(() => useEntry(undefined, {}, undefined, true))).toBe(
      'Cannot register an object with useFn(...): it takes a function of the setup context',
    )
  })
})

describe('UseList', () => {
  // What a server runs is composed when it is built: an entry added later would never run, so it is refused.
  it('refuses an entry once the list is sealed', () => {
    const list = new UseList()
    list.seal()

    expect(() => list.add(useEntry(undefined, noop, undefined, false))).toThrow(ErrPipelineSealed)
  })
})
