import { isValidKey, type AbstractCtor, type Container, type NamedToken } from '@caffeinejs/di'

import type { IContext } from '../../context.js'

/**
 * Gives each request its correlation ID: what `ctx.req.id` returns, and what the framework's log lines about the
 * request and its problems carry. The class a custom provider extends, and the container key it is bound under:
 * `.correlationID(CorrelationIDProvider)`.
 *
 * One provider serves every server of the application. It is called on the first read of `ctx.req.id`, so it is
 * synchronous, and the ID it returns is kept for the request. One that throws is called again on the next read, and
 * what it throws reaches each read. It never reads `ctx.req.id`: that read would call it again.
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
 * The provider `source` names: one that gives a random UUID when there is none.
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
