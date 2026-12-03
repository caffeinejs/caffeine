import { classOrMember } from './decorator_util.js'

export function ContentType(value: string) {
  return classOrMember('ContentType', spec => spec.header('content-type', value))
}
