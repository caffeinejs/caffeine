import { classOrMember } from './decorator_util.js'

/** Sets headers sent with every request of an operation or, on a class, of all its operations. */
export function HeaderMap(headers: Record<string, string>) {
  return classOrMember('HeaderMap', spec => {
    for (const [name, value] of Object.entries(headers)) {
      spec.header(name, value)
    }
  })
}
