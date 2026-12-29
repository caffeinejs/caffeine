import { isValidKey, type AbstractCtor, type Container, type NamedToken } from '@caffeinejs/di'

import type { IContext } from '../../context.js'

/**
 * Generates the correlation IDs that `ctx.req.id` returns. `get` must not read `ctx.req.id`, which would call it again.
 */
export abstract class CorrelationIDProvider {
  /** Only a subclass is a provider. */
  declare protected readonly nominal: never

  abstract get(ctx: IContext): string
}

/** A correlation ID provider written as a function: `.correlationID(ctx => ...)`. */
export type CorrelationIDFunction = (ctx: IContext) => string

/** The container key of a provider: a named token, or a class that is `CorrelationIDProvider` or extends it. */
export type CorrelationIDKey = NamedToken<CorrelationIDProvider> | AbstractCtor<CorrelationIDProvider>

/** What `.correlationID(...)` takes: a provider, the container key of one, or a function. */
export type CorrelationIDSource = CorrelationIDProvider | CorrelationIDKey | CorrelationIDFunction

class FunctionCorrelationIDProvider extends CorrelationIDProvider {
  constructor(readonly get: CorrelationIDFunction) {
    super()
  }
}

/**
 * The provider `source` names, or the default one.
 *
 * @throws ErrNoResolutionForKey when `source` is a key nothing is bound to.
 */
export function resolveCorrelationIDProvider(
  source: CorrelationIDSource | undefined,
  container: Container,
): CorrelationIDProvider {
  if (source === undefined) {
    return new FunctionCorrelationIDProvider(() => crypto.randomUUID())
  }

  if (isKey(source)) {
    return container.get(source)
  }

  return typeof source === 'function' ? new FunctionCorrelationIDProvider(source) : source
}

// A class and a provider function are both functions: a class is a key only when it is the provider class or
// extends it.
function isKey(source: CorrelationIDSource): source is CorrelationIDKey {
  if (typeof source !== 'function') {
    return isValidKey(source)
  }

  return (
    source === CorrelationIDProvider || (source as { prototype?: unknown }).prototype instanceof CorrelationIDProvider
  )
}
