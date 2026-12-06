/**
 * Merges the headers of two levels, a base class and its subclass or a class and its method, with the
 * closer level's values winning on key conflicts.
 */
export function mergeHeaders(base: Headers, over: Headers): Headers {
  const merged = new Headers(base)

  for (const [key, value] of over.entries()) {
    merged.set(key, value)
  }

  return merged
}
