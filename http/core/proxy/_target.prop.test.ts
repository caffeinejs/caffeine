import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { ErrHTTPBadRequest } from '../error/http.js'
import { parseUpstream, targetURL } from './_target.js'

/**
 * The invariant of building a target: whatever path is given, the URL is on the upstream's origin, under its base
 * path, and no dot segment is left in it however it was written.
 *
 * Paths are drawn from the characters that make a dot segment, a second request or another host: `.`, `/`, `\`,
 * escapes of them, `;`, `?`, `#`, `@` and `:`.
 */
const upstreams = [
  'https://a.internal',
  'https://a.internal/v2',
  'http://a.internal:8080/api/v1/',
  'https://a.internal/a.b/c',
].map(parseUpstream)
const upstream = fc.constantFrom(...upstreams)

const confusing = fc.string({
  unit: fc.constantFrom(
    '/',
    '.',
    '\\',
    '%',
    '2',
    'e',
    'E',
    'F',
    '5',
    'c',
    'C',
    '0',
    'd',
    'a',
    ';',
    '?',
    '#',
    '@',
    ':',
    ' ',
    '\t',
    '\x7f',
    '~',
  ),
  maxLength: 14,
})
const escapes = fc
  .array(fc.constantFrom('%2e', '%2E', '%2f', '%2F', '%5c', '%5C', '%00', '%0d', '%0a', '/', '.', '..', ';x', 'a'), {
    maxLength: 8,
  })
  .map(parts => parts.join(''))
const path = fc.oneof(
  confusing,
  confusing.map(rest => `/${rest}`),
  escapes.map(rest => `/${rest}`),
  fc.string({ maxLength: 12 }).map(rest => `/${rest}`),
)

describe('targetURL (property)', () => {
  it.prop([upstream, path])("either refuses a path or keeps the upstream's origin and base path", (target, p) => {
    let url: URL
    try {
      url = targetURL(target, p, '')
    } catch (err) {
      // A bad request, or a path that is not rooted: nothing else may be thrown.
      expect(err instanceof ErrHTTPBadRequest || err instanceof ErrConfiguration).toBe(true)
      return
    }

    expect(url.origin).toBe(target.origin)

    const decoded = decodeURIComponent(url.pathname)
    expect(decoded.startsWith(`${target.basePath}/`)).toBe(true)

    for (const segment of decoded.split('/')) {
      const name = segment.split(';', 1)[0]
      expect(name !== '.' && name !== '..').toBe(true)
    }
  })

  it.prop([upstream, path])(
    "refuses what is not rooted as the application's mistake, and nothing else",
    (target, p) => {
      fc.pre(!p.startsWith('/'))

      expect(() => targetURL(target, p, '')).toThrow(ErrConfiguration)
    },
  )
})
