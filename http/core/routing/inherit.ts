import { REQUEST_HOOK_NAMES } from '../lifecycle/lifecycle.js'
import type { AuthoredHooks } from '../lifecycle/route_definition.js'
import type { RouteAuthz, RouteAuthzOptions, RouteGroupSpec } from './spec.js'

/**
 * Adds one authorization declaration to those of the same group or route. Each `roles` declaration stays a requirement
 * of its own, and `allowAnonymous` sticks once declared.
 */
export function foldAuthz(declared: RouteAuthz | undefined, options: RouteAuthzOptions): RouteAuthz {
  const policies = normalizeList(options.policy)
  const roles = options.roles ?? []
  const allowAnonymous = options.allowAnonymous === true

  return {
    allowAnonymous: allowAnonymous || declared?.allowAnonymous === true,
    // A declaration that opens the level asks for nothing. Any other one that names neither a role nor a policy
    // is asking for the default.
    defaultPolicy: declared?.defaultPolicy === true || (!allowAnonymous && policies.length === 0 && roles.length === 0),
    policies: union(declared?.policies, policies),
    roleGroups: roles.length > 0 ? [...(declared?.roleGroups ?? []), [...roles]] : (declared?.roleGroups ?? []),
    schemes: options.schemes === undefined ? declared?.schemes : union(declared?.schemes, options.schemes),
  }
}

/**
 * Combines a group's authorization with what a route or a group inside it declares. The requirements add up, while the
 * inner `allowAnonymous`, and the inner schemes when it names some, replace the outer ones.
 */
export function mergeAuthz(outer: RouteAuthz | undefined, inner: RouteAuthz | undefined): RouteAuthz | undefined {
  if (outer === undefined) {
    return inner
  }
  if (inner === undefined) {
    return outer
  }

  return {
    allowAnonymous: inner.allowAnonymous,
    defaultPolicy: outer.defaultPolicy || inner.defaultPolicy,
    policies: union(outer.policies, inner.policies),
    roleGroups: [...outer.roleGroups, ...inner.roleGroups],
    schemes: inner.schemes ?? outer.schemes,
  }
}

function union(left: readonly string[] | undefined, right: readonly string[]): readonly string[] {
  return [...new Set([...(left ?? []), ...right])]
}

function normalizeList(value: string | string[] | undefined): string[] {
  if (value == null) {
    return []
  }
  return Array.isArray(value) ? value : [value]
}

/** Applies an enclosing group's declarations to a group nested in it. */
export function inheritGroupSpec<R>(outer: RouteGroupSpec<R>, inner: RouteGroupSpec<R>): RouteGroupSpec<R> {
  return {
    ...inner,
    accept: inner.accept.length > 0 ? inner.accept : outer.accept,
    contentType: inner.contentType !== '' ? inner.contentType : outer.contentType,
    header: mergeMap(outer.header, inner.header),
    bodyLimit: inner.bodyLimit ?? outer.bodyLimit,
    timeout: inner.timeout ?? outer.timeout,
    authz: mergeAuthz(outer.authz, inner.authz),
    levels: concat(outer.levels, inner.levels),
    guards: concat(outer.guards, inner.guards),
    hooks: concatHooks(outer.hooks, inner.hooks),
    catchBy: inner.catchBy?.length ? inner.catchBy : outer.catchBy,
    labels: mergeMap(inner.labels, outer.labels),
  }
}

function mergeMap<K, V>(outer: Map<K, V> | undefined, inner: Map<K, V> | undefined): Map<K, V> | undefined {
  if (outer === undefined) {
    return inner
  }
  if (inner === undefined) {
    return outer
  }

  return new Map([...outer, ...inner])
}

function concat<T>(outer: T[] | undefined, inner: T[] | undefined): T[] | undefined {
  if (outer === undefined) {
    return inner
  }
  if (inner === undefined) {
    return outer
  }

  return [...outer, ...inner]
}

/** Two levels' hooks, point by point, the outer level's first. */
function concatHooks(outer: AuthoredHooks | undefined, inner: AuthoredHooks | undefined): AuthoredHooks | undefined {
  if (outer === undefined) {
    return inner
  }

  if (inner === undefined) {
    return outer
  }

  const merged: Record<string, readonly unknown[]> = {}
  for (const name of REQUEST_HOOK_NAMES) {
    const both = [...(outer[name] ?? []), ...(inner[name] ?? [])]
    if (both.length > 0) {
      merged[name] = both
    }
  }

  return merged as AuthoredHooks
}
