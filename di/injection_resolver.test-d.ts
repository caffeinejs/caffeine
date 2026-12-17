import { bindResolver } from './injection_resolver.js'
import type { Identifier, NamedToken } from './key.js'
import type { Provider } from './provider.js'
/* oxlint-disable @typescript-eslint/no-unused-expressions */
import type { Scope } from './scope.js'

bindResolver(Symbol('allowed'), (ctx, next) => {
  const [binding] = ctx.bindings

  ctx.container.wrapBinding<string>(binding) satisfies Provider<string>
  ctx.container.hasValues satisfies boolean
  binding.id satisfies number
  binding.type satisfies Function | undefined
  binding.primary satisfies boolean | undefined
  binding.order satisfies number | undefined
  binding.scopeID satisfies NamedToken<Scope>
  binding.names satisfies readonly Identifier[]
  binding.labels satisfies readonly symbol[]
  binding.tags.get(Symbol('tag')) satisfies unknown

  return next({ ...ctx, bindings: ctx.bindings.filter(b => b.primary) })
})

bindResolver(Symbol('refused'), (ctx, next) => {
  const [binding] = ctx.bindings

  // @ts-expect-error a resolver does not look up another component
  ctx.container.get
  // @ts-expect-error a resolver does not look up other bindings
  ctx.container.getBindings
  // @ts-expect-error a resolver does not read the live configuration
  ctx.container.scopedConfig
  // @ts-expect-error the factory is compiled after the resolver runs
  binding.factory
  // @ts-expect-error the resolution context is compiled after the resolver runs
  binding.ctx
  // @ts-expect-error a binding is read-only
  binding.tags.set(Symbol('tag'), true)
  // @ts-expect-error a binding is read-only
  binding.names.push('name')
  // @ts-expect-error the values are unknown until they are narrowed
  ctx.container.values.storage

  return next(ctx)
})
