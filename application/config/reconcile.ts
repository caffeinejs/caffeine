import { freezeCopy, isForbiddenKey, isPlainObject } from './tree.js'

/**
 * Returns `next` frozen, reusing each object of `previous` that did not change, and appends to `changed` the dotted
 * path of every value that differs.
 */
export function reconcile<T>(previous: T, next: unknown, changed: string[], path = ''): T {
  if (!isPlainObject(previous) || !isPlainObject(next)) {
    if (deepEquals(previous, next)) {
      return previous
    }

    changed.push(path)
    return freezeCopy(next) as T
  }

  const reported = changed.length
  const out: Record<string, unknown> = {}

  for (const key of Object.keys(next)) {
    if (isForbiddenKey(key)) {
      continue
    }

    const childPath = path === '' ? key : `${path}.${key}`
    if (Object.hasOwn(previous, key)) {
      out[key] = reconcile(previous[key], next[key], changed, childPath)
    } else {
      changed.push(childPath)
      out[key] = freezeCopy(next[key])
    }
  }

  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(next, key) && !isForbiddenKey(key)) {
      changed.push(path === '' ? key : `${path}.${key}`)
    }
  }

  // Nothing reported beneath means every key came back as `previous` holds it, and none was added or removed.
  return changed.length === reported ? previous : (Object.freeze(out) as T)
}

/** Whether two trees hold the same data, stopping at the first difference. */
export function deepEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((element, i) => deepEquals(element, b[i]))
  }

  if (!isPlainObject(a) || !isPlainObject(b)) {
    return false
  }

  let keys = 0
  for (const key of Object.keys(b)) {
    if (isForbiddenKey(key)) {
      continue
    }
    if (!Object.hasOwn(a, key) || !deepEquals(a[key], b[key])) {
      return false
    }
    keys++
  }

  for (const key of Object.keys(a)) {
    if (!isForbiddenKey(key)) {
      keys--
    }
  }

  return keys === 0
}
