import { errMessage } from '@caffeinejs/std/err'

import { appendVary, type VaryReply } from '../../vary.js'
import { ErrConfiguration } from '../error/common.js'
import type { DerivedConstraints } from '../matcher/matcher.js'
import type { RouteOptions } from '../routing/options.js'
import type { ConstraintRequest, ConstraintStrategy } from './constraints.js'
import { kVersionHeader, VERSION_CONSTRAINT } from './keys.js'

// The built-in constraints every matcher implements, and the header each reads.
const BUILT_IN: ReadonlyMap<string, string> = new Map([
  [VERSION_CONSTRAINT, kVersionHeader],
  ['host', 'host'],
])

// What a request deriving nothing hands the matcher, which only reads it.
const NONE: DerivedConstraints = Object.freeze({})

/** What a server's routes declare with `constraint()` and `version()`. */
export interface CompiledConstraints {
  /**
   * Adds each header a route declared to `Vary`, first spelling kept; `undefined` until a route declares one. The
   * server calls it ahead of every `onSend` hook, on a miss too.
   */
  readonly vary: ((reply: VaryReply) => void) | undefined
  /** Whether any route declared a constraint: until one does, nothing is derived. */
  readonly derives: boolean
  /** The value of every declared name this request carries; a name it does not carry is left out. */
  derive(req: ConstraintRequest): DerivedConstraints
  /**
   * What one route registers under, `undefined` for none.
   *
   * @throws ErrConfiguration for a declaration that is not a `Map`, or a name no strategy and no built-in matches.
   */
  of(
    route: { readonly options: Readonly<Partial<RouteOptions>> },
    methods: readonly string[],
    url: string,
  ): DerivedConstraints | undefined
}

/**
 * Compiles the constraints routes declare as they register: custom names derive with `strategies`, the rest with the
 * built-ins.
 */
export function compileConstraints(strategies: readonly ConstraintStrategy<unknown>[]): CompiledConstraints {
  // Every name a request can derive, a custom strategy replacing the built-in of its name. A declared name missing
  // here is refused by `of`.
  const known = new Map<string, (req: ConstraintRequest) => unknown>()
  for (const [name, header] of BUILT_IN) {
    known.set(name, req => req.header(header))
  }
  for (const strategy of strategies) {
    known.set(strategy.name, req => strategy.deriveConstraint(req))
  }

  // What the routes registered so far declared.
  const names = new Set<string>()
  const derivers: Array<readonly [string, (req: ConstraintRequest) => unknown]> = []
  // Lower-cased, so a header is listed once whatever its spelling.
  const headers = new Set<string>()
  // A cache keyed on the URL alone would serve one client another's answer. The first spelling of each header.
  const varied: string[] = []
  const addVary = (reply: VaryReply): void => appendVary(reply, varied)

  return {
    get vary() {
      return varied.length === 0 ? undefined : addVary
    },
    get derives() {
      return derivers.length > 0
    },

    derive(req) {
      let derived: Record<string, unknown> | undefined
      for (const [name, deriver] of derivers) {
        const value = deriver(req)
        if (value !== undefined) {
          ;(derived ??= {})[name] = value
        }
      }
      return derived ?? NONE
    },

    of(route, methods, url) {
      const declared = route.options.constraints
      if (declared === undefined || declared === null || (declared instanceof Map && declared.size === 0)) {
        return undefined
      }

      const where = `${methods.join('|')} ${url}`
      if (!(declared instanceof Map)) {
        throw new ErrConfiguration(
          errMessage(`Cannot serve "${where}": its constraints are not declared with constraint() or version()`)
            .solutions(`Declare them with ".config(constraint(name, value))" or ".config(version('1.0.0'))"`)
            .reference('@caffeinejs/http', ErrConfiguration)
            .build(),
        )
      }

      const constraints: Record<string, unknown> = {}
      for (const [name, { value }] of declared) {
        if (!known.has(name)) {
          throw new ErrConfiguration(
            errMessage(`Cannot serve "${where}": no constraint strategy is named "${name}"`)
              .solutions(
                `Pass its strategy to ".server(...)": "{ constraints: [strategy] }"`,
                'Remove the constraint from the route',
              )
              .reference('@caffeinejs/http', ErrConfiguration)
              .build(),
          )
        }
        constraints[name] = value
      }

      for (const [name, { header }] of declared) {
        if (!names.has(name)) {
          names.add(name)
          derivers.push([name, known.get(name)!])
        }
        if (header !== undefined && !headers.has(header.toLowerCase())) {
          headers.add(header.toLowerCase())
          varied.push(header)
        }
      }

      return constraints
    },
  }
}
