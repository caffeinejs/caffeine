import type { HTTPSetupContext } from '../../plugin.js'
import { ownKeys } from './_merge.js'
import { runConfigurer } from './options.js'
import type { RouteGroupLevel } from './spec.js'

/**
 * What describes a route to whoever lists the application's routes, such as a generated document. It never changes how
 * the route answers: a setting a plugin acts on is a route option.
 *
 * Set with `.detail(...)` on a route. An application may augment it with fields of its own:
 *
 * ```ts
 * import '@caffeinejs/http'
 *
 * declare module '@caffeinejs/http' {
 *   interface RouteDetail {
 *     owners?: readonly string[]
 *   }
 * }
 * ```
 */
export interface RouteDetail {
  /** A short label, shown in lists. */
  summary?: string
  /** The long-form explanation. */
  description?: string
  /** A stable name for the route, which a generated client turns into a method name. */
  operationId?: string
  /** What a reader lists the route under, instead of its group's name. */
  tags?: readonly string[]
  deprecated?: boolean
  externalDocs?: {
    readonly url: string
    readonly description?: string
    readonly [extension: `x-${string}`]: unknown
  }
  /**
   * The route is not part of the application's API, so a reader that describes the application's routes skips it: one
   * the framework or a feature serves on the application's behalf, such as a single-page application's shell, or one
   * the application keeps to itself. It is still served.
   */
  internal?: boolean
  /** A reader that describes the routes lists the HEAD the server answers for this GET route beside it. */
  head?: boolean
}

/**
 * What describes a router or a controller itself, the group-level counterpart of {@link RouteDetail}.
 *
 * It is not copied into the routes: a reader that wants both levels reads them separately. A router nested in another
 * starts from its parent's, field by field.
 */
export interface RouteGroupDetail {
  /** What a reader lists the group's routes under. Default: a name derived from the group's own. */
  name?: string
  /** A short label, shown beside the longer description. */
  summary?: string
  /** The long-form explanation. */
  description?: string
  /** Every route of the group is deprecated, unless it says otherwise. */
  deprecated?: boolean
  externalDocs?: NonNullable<RouteDetail['externalDocs']>
  /** No route of the group is part of the application's API. See {@link RouteDetail.internal}. */
  internal?: boolean
}

/**
 * Writes the detail of one route or router from what the application resolved at start-up.
 *
 * It runs while routes compile: once per route for a route's, and once per router for its own, each time the router is
 * mounted. It sees what was written before it on its own level only. `context.config` is the start-up snapshot. What it
 * throws fails start-up, naming the route or the router that set it.
 *
 * Assigning `undefined` to a field clears it, one a parent router set included, where a plain object holding `undefined`
 * leaves it. It must be synchronous. Replace a nested value rather than mutate one: what a plain object gave is shared
 * by every place the route or the router is served at.
 */
export type RouteDetailConfigurer<D extends RouteDetail | RouteGroupDetail, C = unknown> = (
  detail: D,
  context: Omit<HTTPSetupContext<C>, 'server'>,
) => void | undefined

/** Fields laid over what the level holds, one that is `undefined` leaving it, or a function that writes them. */
export type RouteDetailInput<D extends RouteDetail | RouteGroupDetail, C = unknown> = D | RouteDetailConfigurer<D, C>

/**
 * Folds one level's inputs, in order, onto a fresh object: a later field replaces an earlier one, and one that is
 * `undefined` leaves it.
 *
 * @throws ErrConfiguration when a configurer throws or returns a promise.
 */
export function applyDetail<D extends RouteDetail | RouteGroupDetail>(
  inputs: readonly RouteDetailInput<D>[],
  context: Omit<HTTPSetupContext, 'server'>,
  owner: string,
): D {
  const target: Record<PropertyKey, unknown> = {}

  for (const input of inputs) {
    if (typeof input === 'function') {
      runConfigurer(input, target as D, context, `the detail of "${owner}"`)
      continue
    }

    const fields = input as Record<PropertyKey, unknown>
    for (const key of ownKeys(fields)) {
      // Assigned, an own `__proto__` key would become the prototype of the detail.
      if (key !== '__proto__' && fields[key] !== undefined) {
        target[key] = fields[key]
      }
    }
  }

  return target as D
}

/**
 * Folds each level's detail on its own, then lays them over each other, outermost first. A level already in `resolved`
 * is not folded again, so a router's configurer runs once per mount, shared by every group nested under it.
 *
 * @returns `undefined` when no level declared a detail.
 */
export function resolveGroupDetail(
  levels: readonly RouteGroupLevel[],
  context: Omit<HTTPSetupContext, 'server'>,
  owner: string,
  resolved: WeakMap<RouteGroupLevel, RouteGroupDetail>,
): RouteGroupDetail | undefined {
  let layered: RouteGroupDetail | undefined

  for (const level of levels) {
    if (level.detail === undefined) {
      continue
    }

    let own = resolved.get(level)
    if (own === undefined) {
      own = applyDetail(level.detail, context, level.owner ?? owner)
      resolved.set(level, own)
    }

    layered = { ...layered, ...own }
  }

  return layered
}
