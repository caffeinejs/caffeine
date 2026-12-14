import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { ErrHTTPBadRequest } from '../error/http.js'
import {
  firstSegments,
  joinSegments,
  mappedLocation,
  parseUpstream,
  requestTarget,
  stripSegments,
  targetURL,
} from './_target.js'

/** The error `run` throws, so a test can assert its class and status and never its text. */
function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (err) {
    return err
  }
  return undefined
}

function expectBadRequest(run: () => unknown): void {
  const err = thrown(run)

  expect(err).toBeInstanceOf(ErrHTTPBadRequest)
  expect((err as ErrHTTPBadRequest).statusCode).toBe(400)
}

describe('parseUpstream', () => {
  it.each([
    ['with no path', 'https://billing.internal', 'https://billing.internal', ''],
    ['with a root path', 'https://billing.internal/', 'https://billing.internal', ''],
    ['with a path', 'http://billing.internal:8080/v2', 'http://billing.internal:8080', '/v2'],
    ['with a path ending in a slash', 'https://billing.internal/v2/', 'https://billing.internal', '/v2'],
    ['with an encoded path', 'https://billing.internal/a%20b/c', 'https://billing.internal', '/a%20b/c'],
    ['with a default port', 'https://billing.internal:443/v2', 'https://billing.internal', '/v2'],
  ])('reads an upstream %s', (_name, text, origin, basePath) => {
    expect(parseUpstream(text)).toStrictEqual({ text, origin, basePath })
  })

  it.each<[string, unknown]>([
    ['text that is not a URL', 'billing.internal'],
    ['a value that is not text', 42],
    ['nothing', undefined],
    ['a scheme that is not http', 'ftp://billing.internal'],
    ['a relative URL', '/v2'],
    ['credentials', 'https://user:pass@billing.internal'],
    ['a username alone', 'https://user@billing.internal'],
    ['a query', 'https://billing.internal/v2?a=1'],
    ['an empty query', 'https://billing.internal/v2?'],
    ['a fragment', 'https://billing.internal/v2#top'],
    ['a dot segment', 'https://billing.internal/v2/../x'],
    ['an encoded dot segment', 'https://billing.internal/%2e%2e/x'],
    ['a dot segment with parameters', 'https://billing.internal/..;v=1/x'],
    ['a backslash', 'https://billing.internal/v2\\x'],
    ['an encoded backslash', 'https://billing.internal/v2%5cx'],
    ['an encoded control character', 'https://billing.internal/%0d%0a'],
    ['a malformed escape', 'https://billing.internal/%zz'],
  ])('refuses an upstream with %s', (_name, text) => {
    expect(thrown(() => parseUpstream(text as string))).toBeInstanceOf(ErrConfiguration)
  })
})

describe('requestTarget', () => {
  it.each([
    ['a path alone', '/a/b', '/a/b', ''],
    ['a path and a query', '/a/b?x=1&y=2', '/a/b', 'x=1&y=2'],
    ['an empty query', '/a?', '/a', ''],
    ['a path left encoded', '/a%2Fb/%41?q=%27', '/a%2Fb/%41', 'q=%27'],
    ['a fragment after the path', '/a#top', '/a', ''],
    ['a fragment after the query', '/a?x=1#top', '/a', 'x=1'],
    ['a query holding a question mark', '/a?x=?y', '/a', 'x=?y'],
    ['two leading slashes', '//evil.test/x', '//evil.test/x', ''],
  ])('reads %s', (_name, url, path, query) => {
    expect(requestTarget(url)).toStrictEqual({ path, query })
  })

  it.each([
    ['http://client.test/a/b', '/a/b', ''],
    ['https://client.test/a?x=1', '/a', 'x=1'],
    ['https://client.test/a?x=1#top', '/a', 'x=1'],
    ['http://client.test', '/', ''],
    ['http://client.test?x=1', '/', 'x=1'],
  ])('reads the absolute-form target %s as its path and query', (url, path, query) => {
    expect(requestTarget(url)).toStrictEqual({ path, query })
  })

  it.each([
    ['an empty target', ''],
    ['a target with no path', 'x'],
    ['an asterisk', '*'],
    ['only a query', '?x=1'],
    ['an absolute-form target with no authority', 'http:///x'],
    ['an absolute-form target of another scheme', 'ftp://client.test/x'],
  ])('answers 400 for %s', (_name, url) => {
    expectBadRequest(() => requestTarget(url))
  })
})

describe('stripSegments', () => {
  it.each([
    ['/billing', 1, '/'],
    ['/billing/', 1, '/'],
    ['/billing/x', 1, '/x'],
    ['/billing/x/y', 1, '/x/y'],
    ['/billing/x/y/', 1, '/x/y/'],
    ['/b%69lling/x', 1, '/x'],
    ['/a%2Fb/x', 1, '/x'],
    ['/a/b', 0, '/a/b'],
    ['/a/b/c', 2, '/c'],
    ['/a/b', 5, '/'],
    ['/', 0, '/'],
    ['/', 1, '/'],
  ])('takes the first segments off %s: (%s) is %s', (path, count, rest) => {
    expect(stripSegments(path, count)).toBe(rest)
  })
})

describe('firstSegments', () => {
  it.each([
    ['/billing/x', 1, '/billing'],
    ['/b%69lling/x', 1, '/b%69lling'],
    ['/gateway/billing/x', 2, '/gateway/billing'],
    ['/billing', 1, '/billing'],
    ['/a/b', 0, ''],
  ])('keeps the first segments of %s: (%s) is %s', (path, count, first) => {
    expect(firstSegments(path, count)).toBe(first)
  })
})

describe('joinSegments', () => {
  it.each([
    [['a'], '/a'],
    [['v2', 'invoices', '42'], '/v2/invoices/42'],
    [['a/b', '%41'], '/a%2Fb/%2541'],
    [['a b', 'é', '?#'], '/a%20b/%C3%A9/%3F%23'],
    [['a;b', "it's"], "/a%3Bb/it's"],
  ])('encodes each of %j into %s', (segments, path) => {
    expect(joinSegments(segments)).toBe(path)
  })

  it.each([
    ['an empty segment', ['a', '']],
    ['a dot', ['a', '.']],
    ['a double dot', ['..', 'a']],
    ['no segment', ['']],
    ['a lone surrogate', ['\ud800']],
  ])('answers 400 for %s', (_name, segments) => {
    expectBadRequest(() => joinSegments(segments))
  })

  it('keeps a "%2e" as text, which cannot be read as a dot afterwards', () => {
    const url = targetURL(parseUpstream('https://a.internal'), joinSegments(['%2e%2e', 'x']), '')

    expect(url.pathname).toBe('/%252e%252e/x')
  })

  // `ctx.req.param('id')!` under a route with no `:id`: sent on, it would ask for the segment "undefined".
  it("refuses a segment that is not a string as the application's mistake", () => {
    expect(() => joinSegments(['invoices', undefined as unknown as string])).toThrow(ErrConfiguration)
  })
})

describe('targetURL', () => {
  const root = parseUpstream('https://a.internal')
  const based = parseUpstream('https://a.internal/v2/')

  it.each([
    ['a path', root, '/a/b', 'q=1', 'https://a.internal/a/b?q=1'],
    ['the root', root, '/', '', 'https://a.internal/'],
    ['a path under a base path', based, '/a/b', '', 'https://a.internal/v2/a/b'],
    ['the root under a base path', based, '/', '', 'https://a.internal/v2/'],
    ['a trailing slash', based, '/a/', 'x=1', 'https://a.internal/v2/a/?x=1'],
    ['a space as %20', based, '/a b', '', 'https://a.internal/v2/a%20b'],
    ['an escaped slash left as sent', based, '/a%2Fb', '', 'https://a.internal/v2/a%2Fb'],
    ['an escaped letter left as sent', based, '/%41', '', 'https://a.internal/v2/%41'],
    ['parameters that are not dots', based, '/a;v=1/b', '', 'https://a.internal/v2/a;v=1/b'],
    ['dots inside a name', based, '/a../.b/...', '', 'https://a.internal/v2/a../.b/...'],
  ])('builds the URL of %s', (_name, upstream, path, query, expected) => {
    expect(targetURL(upstream, path, query).href).toBe(expected)
  })

  it.each([
    ['a dot segment', '/../x'],
    ['a dot segment at the end', '/a/..'],
    ['a single dot', '/./x'],
    ['an encoded dot segment', '/%2e%2e/x'],
    ['an upper-case encoded dot segment', '/a/%2E/x'],
    ['an encoded slash around dots', '/a%2F..%2Fx'],
    ['a dot segment with parameters', '/..;v=1/x'],
    ['a single dot with parameters', '/a/.;x/b'],
    ['an encoded backslash', '/%5c..%5cx'],
    ['a backslash', '/a\\b'],
    ['an encoded line break', '/%0d%0a'],
    ['an encoded null', '/%00'],
    ['an encoded delete character', '/a%7f'],
    ['a raw control character', '/a\tb'],
    ['a malformed escape', '/%zz'],
    ['a truncated escape', '/a%2'],
    ['a question mark', '/a?b'],
    ['a number sign', '/a#b'],
    ['an escape of invalid UTF-8', '/%ff'],
  ])('answers 400 for %s', (_name, path) => {
    expectBadRequest(() => targetURL(based, path, ''))
    expectBadRequest(() => targetURL(root, path, ''))
  })

  it('keeps the upstream host for a path that starts with two slashes', () => {
    const url = targetURL(root, '//evil.test/x', '')

    expect(url.origin).toBe('https://a.internal')
    expect(url.host).toBe('a.internal')
    expect(url.pathname).toBe('//evil.test/x')
  })

  it('keeps the base path in front of a path that starts with two slashes', () => {
    const url = targetURL(based, '//evil.test/x', '')

    expect(url.origin).toBe('https://a.internal')
    expect(url.pathname).toBe('/v2//evil.test/x')
  })

  it('keeps the upstream host for a path that looks like an authority or a scheme', () => {
    for (const path of ['/@evil.test/x', '/:80/x', '/https://evil.test/x', '/a@evil.test']) {
      expect(targetURL(root, path, '').origin, path).toBe('https://a.internal')
    }
  })

  it('sends the query as given, whatever it holds', () => {
    expect(targetURL(root, '/a', 'a=1&b=/../x?y').search).toBe('?a=1&b=/../x?y')
    expect(targetURL(root, '/a', '').search).toBe('')
    // A second "?" is the first character of the query: dropped, "?tag" would become "tag".
    expect(targetURL(root, '/a', '?tag=blue').search).toBe('??tag=blue')
  })

  it('refuses whatever the URL parser takes out of the base path', () => {
    const escaping = { text: '', origin: 'https://a.internal', basePath: '/v2/..' }

    expectBadRequest(() => targetURL(escaping, '/x', ''))
  })

  it("refuses a path that does not start with a slash as the application's mistake", () => {
    expect(thrown(() => targetURL(root, 'a/b', ''))).toBeInstanceOf(ErrConfiguration)
    expect(thrown(() => targetURL(root, '', ''))).toBeInstanceOf(ErrConfiguration)
  })

  it('keeps an escaped slash of a segment list in its segment, and refuses one that reads as dot segments', () => {
    expect(targetURL(based, joinSegments(['invoices', 'a/b']), '').pathname).toBe('/v2/invoices/a%2Fb')
    expectBadRequest(() => targetURL(based, joinSegments(['invoices', 'a/../../x']), ''))
  })
})

describe('mappedLocation', () => {
  const based = parseUpstream('http://b.internal/v2')
  const root = parseUpstream('http://b.internal')

  it.each([
    ['a path under the base path', based, '/billing', '/v2/login?x=1#t', '/billing/login?x=1#t'],
    ['the base path itself', based, '/billing', '/v2', '/billing'],
    ['the base path, served at the root', based, '', '/v2', '/'],
    ['a path, with no base path', root, '/billing', '/login', '/billing/login'],
    ['a URL of the upstream', based, '/billing', 'http://b.internal/v2/login', '/billing/login'],
    [
      'a URL of the upstream with its default port',
      based,
      '/billing',
      'http://b.internal:80/v2/login',
      '/billing/login',
    ],
    // Without its `#`, a browser carries the fragment of the page it left over to the next.
    ['a path that clears the fragment', based, '/billing', '/v2/login#', '/billing/login#'],
    ['a path with an empty query', based, '/billing', '/v2/login?', '/billing/login?'],
    ['a path relative to the request', based, '/billing', 'login', '/billing/a/login'],
  ])('leads %s back to where it is served', (_name, upstream, servedAt, location, mapped) => {
    const url = targetURL(upstream, '/a/b', '')

    expect(mappedLocation(location, url, upstream, servedAt)).toBe(mapped)
  })

  it.each([
    ['a path outside the base path', based, '/billing', '/login'],
    ['a path that only starts like the base path', based, '/billing', '/v2x/y'],
    ['a path whose dots leave the base path', based, '/billing', '/v2/../admin'],
    ['another origin', based, '/billing', 'https://other.test/x'],
    ['another scheme of the same host', based, '/billing', 'https://b.internal/v2/x'],
    ['another host with no scheme', based, '/billing', '//other.test/x'],
    ['what is not a URL', based, '/billing', 'http://['],
    // Mapped, each of these would read as the name of another host.
    ['a second slash under the base path', based, '', '/v2//evil.test'],
    ['a backslash under the base path', based, '', '/v2/\\evil.test'],
    ['a tab between two slashes', based, '', '/v2/\t/evil.test'],
    ['any path, where the client made the prefix a backslash', based, '/\\evil.test', '/v2/x'],
  ])('leaves %s as it is', (_name, upstream, servedAt, location) => {
    const url = targetURL(upstream, '/a/b', '')

    expect(mappedLocation(location, url, upstream, servedAt)).toBe(location)
  })
})
