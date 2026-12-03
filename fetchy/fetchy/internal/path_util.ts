// A path's placeholders, such as `{id}`. Global, for `matchAll`, which keeps no state on it.
export const PLACEHOLDER = /\{(\w+)\}/g

// A path as written, led by one slash. A trailing slash is kept: a server may route `/users/` apart from `/users`.
export function normalizePath(path: string): string {
  if (!path) {
    return ''
  }

  return path.startsWith('/') ? path : `/${path}`
}

// One slash at the joint, and the trailing slash of the last path written, as written. Empty when neither has a path:
// the request builder decides what that calls, the base URL's own path or the root. A base of `/` alone, as `@API('/')`
// writes, adds nothing: the path after it brings its own slash.
export function joinPaths(base: string, path: string): string {
  const prefix = normalizePath(base)
  const suffix = normalizePath(path)

  if (suffix === '') {
    return prefix === '/' ? '' : prefix
  }

  return `${prefix.endsWith('/') ? prefix.slice(0, -1) : prefix}${suffix}`
}
