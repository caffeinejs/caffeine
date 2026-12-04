import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { ErrConfiguration } from '../error/common.js'
import {
  literalPrefix,
  joinRoutePath,
  normalizeGroupPath,
  normalizeLiteralPath,
  normalizeRoutePath,
  parseRoutePattern,
  routeURL,
  underPrefix,
} from './paths.js'
import { Router } from './programmatic/programmatic.js'

const text = (text: string) => ({ kind: 'text', text })
const param = (name: string, regex?: string) => ({ kind: 'param', name, regex })
const wildcard = { kind: 'wildcard' }
const optional = { kind: 'optional' }

describe('parseRoutePattern', () => {
  // A caller reading a route path must split it as the route syntax does, or literal text would be read as part of a
  // parameter's name, and a "/" in a regex as a segment boundary.
  it.each([
    ['/users/:id', [text('/users/'), param('id')]],
    [
      '/at/:hour(^\\d{2})h:minute(^\\d{2})m',
      [text('/at/'), param('hour', '^\\d{2}'), text('h'), param('minute', '^\\d{2}'), text('m')],
    ],
    ['/x/:a-:b.json', [text('/x/'), param('a'), text('-'), param('b'), text('.json')]],
    ['/teams/:$team([a-z]+)', [text('/teams/'), param('$team', '[a-z]+')]],
    ['/d/:p((a|b)/\\))/x', [text('/d/'), param('p', '(a|b)/\\)'), text('/x')]],
    ['/service::name', [text('/service:name')]],
    ['/files/*', [text('/files/'), wildcard]],
    // After a parameter, a "*" is text up to the next segment.
    ['/download/:id-file*name', [text('/download/'), param('id'), text('-file*name')]],
    ['/d/:id/*', [text('/d/'), param('id'), text('/'), wildcard]],
    // An optional last segment: what follows the mark may be absent, the "/" that starts the segment included.
    ['/items/:id?', [text('/items'), optional, text('/'), param('id')]],
    ['/items/:id?/', [text('/items'), optional, text('/'), param('id'), text('/')]],
    ['/:id?', [optional, text('/'), param('id')]],
    ['/opt/:lat-:lng?', [text('/opt'), optional, text('/'), param('lat'), text('-'), param('lng')]],
    ['/reports/:id.json?', [text('/reports'), optional, text('/'), param('id'), text('.json')]],
    ['/:tenant/::summary?', [text('/'), param('tenant'), optional, text('/:summary')]],
    // Not optional: a "?" anywhere else is part of the name, and a segment holding a regex is never optional.
    ['/r/:id(\\d+)-:x?', [text('/r/'), param('id', '\\d+'), text('-'), param('x?')]],
    ['/item-:id?', [text('/item-'), param('id?')]],
    ['/items/:id?/x', [text('/items/'), param('id?'), text('/x')]],
  ])('splits %s as the route syntax reads it', (pattern, parts) => {
    expect(parseRoutePattern(pattern)).toEqual(parts)
  })

  // An unclosed regex runs to the end of the path: the router refuses it when the route registers.
  it('reads an unclosed regex to the end of the path', () => {
    expect(parseRoutePattern('/a/:id(\\d+')).toEqual([text('/a/'), param('id', '\\d+')])
  })
})

describe('normalizeGroupPath', () => {
  // Group paths join by plain concatenation: each must be rooted and end without a "/", or the join doubles a slash.
  it.each([
    ['api', '/api'],
    ['/api/', '/api'],
    ['/', ''],
    ['', ''],
    ['//catalog', '/catalog'],
    ['/a::b', '/a::b'],
  ])('reads %j as %j', (path, expected) => {
    expect(normalizeGroupPath(path)).toBe(expected)
  })

  // A router, group, controller or mount path is simple: it holds literal segments only, and the routes under it hold
  // the parameters.
  it.each(['/user/:id', '/t/:id(\\d+)', '/geo/:lat-:lng', '/files/*', '/pets/:id?'])(
    'refuses %j, which holds a parameter, a wildcard or an optional segment',
    path => {
      expect(firstLine(() => normalizeGroupPath(path))).toBe(
        `Cannot use "${path}" as a router path: it holds a parameter, a wildcard or an optional segment`,
      )
    },
  )

  // Read rooted, as the router reads it: `::summary?` becomes `/::summary?`, an optional segment.
  it('refuses a path that holds an optional segment only once rooted', () => {
    expect(firstLine(() => normalizeGroupPath('::summary?'))).toBe(
      'Cannot use "::summary?" as a router path: it holds a parameter, a wildcard or an optional segment',
    )
  })

  // A middleware under a router compares its path with the request's as text: a router path the matcher reads as a
  // pattern would let a request reach a route that middleware never sees.
  it('refuses at start-up a router whose path holds a pattern only once rooted', async () => {
    const path: string = '::summary?'
    const app = createWebApplication().mount(new Router(path).use('/', (_ctx, next) => next()).get('/', () => 'ok'))

    try {
      await expect(app.bootstrap()).rejects.toThrow(
        'Cannot use "::summary?" as a router path: it holds a parameter, a wildcard or an optional segment',
      )
    } finally {
      await app.close().catch(() => undefined)
    }
  })
})

describe('normalizeRoutePath', () => {
  // A trailing slash never makes another route: "/x/" and "/x" are one route.
  it.each([
    ['x/', '/x'],
    ['/pets/', '/pets'],
    ['', '/'],
    ['/', '/'],
  ])('reads %j as %j', (path, expected) => {
    expect(normalizeRoutePath(path)).toBe(expected)
  })
})

describe('normalizeLiteralPath', () => {
  // A leading "//" names another host to a browser: a run of leading slashes is read as one.
  it.each([
    ['//catalog', '/catalog'],
    ['///a/', '/a'],
    ['/v*/x', '/v*/x'],
  ])('reads %j as %j', (path, expected) => {
    expect(normalizeLiteralPath(path)).toBe(expected)
  })
})

describe('literalPrefix', () => {
  it.each([
    ['/a/', { exact: '/a', under: '/a/' }],
    ['/', { exact: '', under: '/' }],
  ])('reads %j as %j', (path, expected) => {
    expect(literalPrefix(path)).toEqual(expected)
  })
})

describe('underPrefix', () => {
  // A prefix covers whole segments: "/a" must not cover "/ab".
  it.each([
    ['/a', true],
    ['/a/b', true],
    ['/ab', false],
  ])('reads %j under "/a" as %j', (path, expected) => {
    expect(underPrefix(path, literalPrefix('/a'))).toBe(expected)
  })
})

describe('joinRoutePath', () => {
  // A route at "/" is its group's own path.
  it.each([
    ['', '/', '/'],
    ['/r', '/', '/r'],
    ['/r', '/x', '/r/x'],
  ])('joins %j and %j as %j', (base, routePath, expected) => {
    expect(joinRoutePath(base, routePath)).toBe(expected)
  })
})

describe('routeURL', () => {
  // Plugins name a route's URL from raw configuration: each part is normalized as the server normalizes it.
  it.each([
    [undefined, '/', '/openapi.json', '/openapi.json'],
    ['/v1/', 'pets', '/', '/v1/pets'],
    [undefined, '/v1/', 'x/', '/v1/x'],
  ])('joins %j, %j and %j as %j', (prefix, groupPath, routePath, expected) => {
    expect(routeURL(prefix, groupPath, routePath)).toBe(expected)
  })
})

function firstLine(fn: () => unknown): string {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(ErrConfiguration)
    return (err as Error).message.split('\n')[0]!
  }

  throw new Error('expected a throw')
}
