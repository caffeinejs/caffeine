import { classOrMember } from './decorator_util.js'

export function Accept(value: string) {
  return classOrMember('Accept', spec => spec.header('accept', value))
}
