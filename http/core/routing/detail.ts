import type { HTTPSetupContext } from '../../plugin.js'
import { ownKeys } from './_merge.js'
import { runConfigurer } from './options.js'
import type { RouteGroupLevel } from './spec.js'

/**
 * Describes a route to a reader of the application's routes, such as a generated document; it never changes how the
 * route answers. An application may augment it with fields of its own.
 *
 * @example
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
   * The route is not part of the application's API, so a reader that describes the application's routes skips it. It is
   * still served.
   */
  internal?: boolean
  /** A reader that describes the routes lists the HEAD the server answers for this GET route beside it. */
  head?: boolean
}

/**
 * Describes a router or a controller itself, as {@link RouteDetail} describes a route. A nested router starts from its
 * parent's, field by field.
 */
export interface RouteGroupDetail {
  /** What a reader lists the group's routes under. Default: a name derived from the group's own. */
  name?: string
  /** A short label, shown beside the longer description. */
  summary?: string
  description?: string
  /** Every route of the group is deprecated, unless it says otherwise. */
  deprecated?: boolean
  externalDocs?: NonNullable<RouteDetail['externalDocs']>
  /** No route of the group is part of the application's API. See {@link RouteDetail.internal}. */
  internal?: boolean
}

/**
 * Writes the detail of a route or a router from the start-up configuration. It must be synchronous; assign `undefined`
 * to clear a field, and replace a nested value rather than mutate it, since other routes may share it.
 */
export type RouteDetailConfigurer<D extends RouteDetail | RouteGroupDetail, C = unknown> = (
  detail: D,
  context: Omit<HTTPSetupContext<C>, 'server'>,
) => void | undefined

/** Fields laid over those already set, or a function that writes them. A field that is `undefined` is ignored. */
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
 * Lays the detail of each level over the one above it, folding a level once however many groups share it.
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
