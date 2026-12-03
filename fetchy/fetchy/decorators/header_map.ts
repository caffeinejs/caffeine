import { classOrMember } from './decorator_util.js'

/**
 * Appends a set of default headers, usable at class level (applies to every method) or method
 * level (applies to that method only).
 */
export function HeaderMap(headers: Record<string, string>) {
  return classOrMember('HeaderMap', spec => {
    for (const [name, value] of Object.entries(headers)) {
      spec.header(name, value)
    }
  })
}
