import { notNil } from '../internal/util/assert/not_nil.js'
import { Ctor } from '../types.js'
import { extendInjectableAttributes } from './registrar/index.js'

/** Registers the component only when one of the given profiles is active. */
export function Profile(profile: string, ...profiles: string[]) {
  notNil(profile, `@${Profile.name}(): parameter profile is required.`)

  return (target: Ctor, context: ClassDecoratorContext) => {
    extendInjectableAttributes(context.metadata, target, config => config.profiles([profile, ...profiles]))
  }
}
