import { DeferredCtor } from '@caffeinejs/di'
import type { Binding, InjectionToken } from '@caffeinejs/di'
import { buildBindingGraph } from '@caffeinejs/di/graph'

export function resolveKey(key: InjectionToken): InjectionToken {
  return key instanceof DeferredCtor ? key.unwrap() : key
}

export function exclusiveDeps(
  entries: Iterable<[InjectionToken, Binding]>,
  isolatedKeys: Set<InjectionToken>,
): Set<InjectionToken> {
  const forward = buildForwardMap(entries)
  const reverse = new Map<InjectionToken, Set<InjectionToken>>()

  for (const [k, deps] of forward) {
    for (const dep of deps) {
      if (!reverse.has(dep)) {
        reverse.set(dep, new Set())
      }
      reverse.get(dep)!.add(k)
    }
  }

  const candidates = new Set<InjectionToken>()
  const queue: InjectionToken[] = [...isolatedKeys].flatMap(k => [...(forward.get(k) ?? [])])
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i]!
    if (!candidates.has(k) && !isolatedKeys.has(k)) {
      candidates.add(k)
      for (const dep of forward.get(k) ?? []) {
        queue.push(dep)
      }
    }
  }

  let changed = true
  while (changed) {
    changed = false
    for (const k of [...candidates]) {
      const dependents = reverse.get(k) ?? new Set<InjectionToken>()
      const hasExternalDependent = [...dependents].some(d => !candidates.has(d) && !isolatedKeys.has(d))
      if (hasExternalDependent) {
        candidates.delete(k)
        changed = true
      }
    }
  }

  return candidates
}

export function allTransitiveDeps(
  entries: Iterable<[InjectionToken, Binding]>,
  roots: Set<InjectionToken>,
): Set<InjectionToken> {
  return reachable(buildForwardMap(entries), roots)
}

/**
 * Everything the roots depend on, the members of the collections they receive included.
 */
export function focusedDeps(entries: [InjectionToken, Binding][], roots: Set<InjectionToken>): Set<InjectionToken> {
  const forward = buildForwardMap(entries)
  const keys = new Map(entries.map(([key, binding]) => [binding.id, key]))

  for (const { fromID, toID, kind } of buildBindingGraph(entries).edges) {
    if (kind === 'injection' || kind === 'property-injection') {
      forward.get(keys.get(fromID)!)!.add(keys.get(toID)!)
    }
  }

  return reachable(forward, roots)
}

function reachable(forward: Map<InjectionToken, Set<InjectionToken>>, roots: Set<InjectionToken>): Set<InjectionToken> {
  const result = new Set<InjectionToken>()
  const queue: InjectionToken[] = [...roots].flatMap(k => [...(forward.get(k) ?? [])])
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i]!
    if (!result.has(k) && !roots.has(k)) {
      result.add(k)
      for (const dep of forward.get(k) ?? []) {
        queue.push(dep)
      }
    }
  }
  return result
}

function buildForwardMap(entries: Iterable<[InjectionToken, Binding]>): Map<InjectionToken, Set<InjectionToken>> {
  const forward = new Map<InjectionToken, Set<InjectionToken>>()

  for (const [k, b] of entries) {
    const deps = new Set<InjectionToken>()
    for (const d of b.injections) {
      if (d.key) {
        deps.add(resolveKey(d.key))
      }
    }
    for (const d of b.injectableProperties.values()) {
      if (d.key) {
        deps.add(resolveKey(d.key))
      }
    }
    if (b.source?.ctor) {
      deps.add(b.source.ctor)
    }
    forward.set(k, deps)
  }

  return forward
}
