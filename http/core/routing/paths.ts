import { errMessage } from '@caffeinejs/std/err'

import { ErrConfiguration } from '../error/common.js'

/** The path a route registers under: its group's whole path and its own, both normalized. */
export function joinRoutePath(base: string, routePath: string): string {
  return routePath === '/' ? base || '/' : base + routePath
}

/**
 * The URL a route answers at: its prefix, group path and route path, joined as the server joins them. Each part may be
 * a raw path from configuration.
 *
 * @throws ErrConfiguration when the prefix or the group path holds a parameter, a wildcard or an optional segment.
 */
export function routeURL(prefix: string | undefined, groupPath: string, routePath: string): string {
  const base = (prefix === undefined ? '' : normalizeGroupPath(prefix)) + normalizeGroupPath(groupPath)
  return joinRoutePath(base, normalizeRoutePath(routePath))
}

/** One piece of a route path, as {@link parseRoutePattern} reads it. */
export type RoutePatternPart =
  /** Literal text, `::` read as `:`. */
  | { readonly kind: 'text'; readonly text: string }
  /** A parameter, whose value lies within one segment; `regex` restricts it, without its parentheses. */
  | { readonly kind: 'param'; readonly name: string; readonly regex: string | undefined }
  /** `*`: the rest of the path. */
  | { readonly kind: 'wildcard' }
  /** Where the path's optional last segment starts: the path also matches without what follows. */
  | { readonly kind: 'optional' }

/** The router's optional segment: the path's last, starting with `:`, holding no regex, and ending in `?`. */
const OPTIONAL_SEGMENT = /\/:[^/()]*\?\/?$/

/**
 * Splits a route path by Caffeine's route syntax, without checking it: a malformed path is refused when the route
 * registers.
 */
export function parseRoutePattern(path: string): RoutePatternPart[] {
  const optional = OPTIONAL_SEGMENT.exec(path)
  if (optional === null) {
    return scan(path)
  }

  // Read without the "?" that makes the segment optional.
  const segment = optional[0].replace(/\?(\/?)$/, '$1')
  return [...scan(path.slice(0, optional.index)), { kind: 'optional' }, ...scan(segment)]
}

function scan(pattern: string): RoutePatternPart[] {
  const parts: RoutePatternPart[] = []
  let text = ''
  // A "*" after a parameter, in its segment, is text.
  let afterParam = false

  const flush = (): void => {
    if (text !== '') {
      parts.push({ kind: 'text', text })
      text = ''
    }
  }

  let i = 0
  while (i < pattern.length) {
    const char = pattern[i]!

    if (char === ':' && pattern[i + 1] === ':') {
      text += ':'
      i += 2
    } else if (char === ':') {
      flush()
      const name = /^[^(\-./]*/.exec(pattern.slice(i + 1))![0]
      i += 1 + name.length
      let regex: string | undefined
      if (pattern[i] === '(') {
        // An unclosed regex runs to the end of the path: the router refuses it when the route registers.
        const end = endOfRegex(pattern, i)
        regex = pattern.slice(i + 1, end)
        i = end + 1
      }
      parts.push({ kind: 'param', name, regex })
      afterParam = true
    } else if (char === '*' && !afterParam) {
      flush()
      parts.push({ kind: 'wildcard' })
      i++
    } else {
      text += char
      afterParam &&= char !== '/'
      i++
    }
  }

  flush()
  return parts
}

/**
 * Normalizes the path of a router, group, controller, prefix or mount: rooted, without a trailing `/`, and `''` for the
 * root. Such a path holds literal segments only.
 *
 * @throws ErrConfiguration when the path holds a parameter, a wildcard or an optional segment.
 */
export function normalizeGroupPath(path: string): string {
  const normalized = normalizeLiteralPath(path)
  if (parseRoutePattern(normalized).some(part => part.kind !== 'text')) {
    throw new ErrConfiguration(
      errMessage(`Cannot use "${path}" as a router path: it holds a parameter, a wildcard or an optional segment`)
        .solutions(
          'Put the parameter, the wildcard or the optional segment on a route: a router, group, controller or mount path holds literal segments only',
        )
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  return normalized
}

/** A route path: rooted, without a trailing `/`. The root is `/`. */
export function normalizeRoutePath(path: string): string {
  return trimTrailingSlashes(rooted(path)) || '/'
}

/** A path compared as plain text, such as a base path: rooted, without a trailing `/`, and `''` for the root. */
export function normalizeLiteralPath(path: string): string {
  return trimTrailingSlashes(rooted(path))
}

/** A literal path prefix: the path itself, and everything under it on whole segments. */
export interface LiteralPrefix {
  readonly exact: string
  readonly under: string
}

/** The prefix `path` names: `/a/` covers `/a` and `/a/b`, not `/ab`. */
export function literalPrefix(path: string): LiteralPrefix {
  const exact = normalizeLiteralPath(path)
  return { exact, under: `${exact}/` }
}

/** Whether `path` is `prefix` itself or under it. */
export function underPrefix(path: string, prefix: LiteralPrefix): boolean {
  return path === prefix.exact || path.startsWith(prefix.under)
}

// A leading run of "/" is one: a path starting "//" names another host to a browser.
function rooted(path: string): string {
  let start = 0
  while (path[start] === '/') {
    start++
  }

  return `/${path.slice(start)}`
}

// A loop, not `/\/+$/`: that backtracks quadratically over a long run of slashes followed by anything else.
function trimTrailingSlashes(path: string): string {
  let end = path.length
  while (end > 0 && path[end - 1] === '/') {
    end--
  }

  return path.slice(0, end)
}

/** The index of the `)` closing the regex that opens at `at`, escapes and nested groups included. */
function endOfRegex(pattern: string, at: number): number {
  let depth = 0

  for (let i = at; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      i++
    } else if (pattern[i] === '(') {
      depth++
    } else if (pattern[i] === ')' && --depth === 0) {
      return i
    }
  }

  return pattern.length
}
