import { Binding, uniqueBinding } from '../../../binding.js'
import { ContainerOps } from '../../../container_interface.js'
import { ErrNoUniqueInjectionForKey } from '../../../errors.js'
import { InjectionToken, keyStr, TypedKey } from '../../../key.js'
import { describeContext } from './_fmt.js'
import type { BuiltInResolverContext } from './context.js'

export function excludeSelf<T>(
  bindings: Binding<T>[],
  consumerKey: InjectionToken,
  depKey: InjectionToken,
  container: ContainerOps,
): Binding<T>[] {
  if (consumerKey === depKey) {
    return bindings
  }

  const self = new Set(container.getBindings(consumerKey as TypedKey<T>))

  return self.size > 0 ? bindings.filter(b => !self.has(b)) : bindings
}

/**
 * The binding an injection wanting exactly one receives out of the ones the chain handed on: the only one, or the
 * primary among several.
 */
export function uniqueBindingOrThrow(ctx: BuiltInResolverContext, key: InjectionToken): Binding<unknown> | undefined {
  const binding = uniqueBinding(ctx.bindings)

  if (binding === undefined && ctx.bindings.length > 1) {
    throw new ErrNoUniqueInjectionForKey(
      key,
      `${describeContext(ctx)}: Found more than one component bound to the key "${keyStr(key)}" when a single one was expected`,
    )
  }

  return binding
}
