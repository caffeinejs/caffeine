import { kAspectPointcuts, type Pointcut } from './aop.js'
import { BindingSpec } from './binding_spec.js'

/** Configures an aspect registered with `container.aspect()`: a {@link BindingSpec} that takes pointcuts too. */
export class AspectSpec<TValue, K = unknown> extends BindingSpec<TValue, K> {
  /** Sets what the aspect intercepts, in place of the pointcuts of an earlier call. */
  pointcuts(first: Pointcut, ...rest: Pointcut[]): this {
    this.binding.tags.set(kAspectPointcuts, [first, ...rest])

    return this
  }
}
