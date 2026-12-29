import { errMessage } from './internal/util/errutil/index.js'
import { keyStr, InjectionToken, Identifier } from './key.js'
import { Ctor } from './types.js'

/** The base class of the `Err*` classes of this package. */
export class CaffeineIoCError extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

/** Thrown when one instance of a key is asked for, several are bound and none is primary. */
export class ErrNoUniqueInjectionForKey extends CaffeineIoCError {
  constructor(key: InjectionToken, message?: string) {
    super(
      errMessage(
        message ?? `Found more than one component bound to the key "${keyStr(key)}" when a single one was expected`,
      )
        .solutions(
          `Use allOf(key) if you want to inject multiple instances bound to the key "${keyStr(key)}"`,
          `Use @Named providing a name to differentiate injectables and inject the dependency using it`,
          `Use @Primary to specify an unique injectable`,
          `Use @Conditional to register injectables only when their conditions pass, leaving one for the given key`,
        )
        .reference('@caffeinejs/di', ErrNoUniqueInjectionForKey)
        .build(),
      'ERR_NO_UNIQUE_INJECTION',
    )
    this.name = 'ErrNoUniqueInjectionForKey'
  }
}

/** Thrown when nothing is bound to the key asked for. */
export class ErrNoResolutionForKey extends CaffeineIoCError {
  constructor(message: string) {
    super(message, 'ERR_NO_RESOLUTION_FOR_KEY')
    this.name = 'ErrNoResolutionForKey'
  }
}

/** Thrown when a binding names a scope the container does not have. */
export class ErrScopeNotRegistered extends CaffeineIoCError {
  /**
   * @param scope - The scope's label, such as `Request`.
   * @param reason - Why the container does not have it, such as `it is not registered`.
   */
  constructor(key: InjectionToken | undefined, scope: string, reason: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot use scope "${scope}" for "${keyStr(key)}": ${reason}`)
        .solutions(...solutions)
        .reference('@caffeinejs/di', ErrScopeNotRegistered)
        .build(),
      'ERR_SCOPE_NOT_REGISTERED',
    )
    this.name = 'ErrScopeNotRegistered'
  }
}

/** Thrown by `bindScope()` for a scope that is already registered. */
export class ErrScopeAlreadyRegistered extends CaffeineIoCError {
  constructor(scopeID: Identifier) {
    super(
      errMessage(`Scope "${scopeID.toString()}" is already registered`)
        .reference('@caffeinejs/di', ErrScopeAlreadyRegistered)
        .build(),
      'ERR_SCOPE_ALREADY_REGISTERED',
    )
    this.name = 'ErrScopeAlreadyRegistered'
  }
}

/** Thrown when decorators give a component the same name twice. */
export class ErrRepeatedInjectableConfiguration extends CaffeineIoCError {
  constructor(message: string) {
    super(message, 'ERR_REPEATED_INJECTABLE')
    this.name = 'ErrRepeatedInjectableConfiguration'
  }
}

/** Thrown when a key ends up with a second binding, whatever made either of them. */
export class ErrDuplicateBinding extends CaffeineIoCError {
  constructor(key: InjectionToken) {
    super(
      errMessage(`Cannot register "${keyStr(key)}": a binding is already registered under this key`)
        .solutions(
          `Remove the bind() of a class that is already decorated, or set the "decorators" option to false`,
          `Bind each implementation under its own key, share one with .extends() or .names(), and mark the default with .primary()`,
          `Give one of the bindings a profile or a condition, so that only one of them is registered`,
        )
        .reference('@caffeinejs/di', ErrDuplicateBinding)
        .build(),
      'ERR_DUPLICATE_BINDING',
    )
    this.name = 'ErrDuplicateBinding'
  }
}

/** Thrown when a binding or one of its conditions is invalid. */
export class ErrInvalidBinding extends CaffeineIoCError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'ERR_INVALID_BINDING', options)
    this.name = 'ErrInvalidBinding'
  }
}

/** Thrown when a decorator is given a value it does not accept, or put where it does not apply. */
export class ErrInvalidDecorator extends CaffeineIoCError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'ERR_INVALID_DECORATOR', options)
    this.name = 'ErrInvalidDecorator'
  }
}

/** Thrown when an aspect has no pointcut or is not a singleton, and when a method it selects cannot be replaced. */
export class ErrInvalidAspect extends CaffeineIoCError {
  constructor(message: string) {
    super(message, 'ERR_INVALID_ASPECT')
    this.name = 'ErrInvalidAspect'
  }
}

/** Thrown when a component extends a class that is itself registered as a component. */
export class ErrInjectableBase extends CaffeineIoCError {
  static readonly code = 'ERR_INJECTABLE_BASE'
  override readonly code = ErrInjectableBase.code

  constructor(child: string, base: string) {
    super(
      errMessage(
        `Cannot register "${child}" extending "${base}": "${base}" is marked as @Injectable and cannot be used as an extension base. ` +
          `Remove @Injectable from "${base}" or make it abstract.`,
      )
        .reference('@caffeinejs/di', ErrInjectableBase)
        .build(),
      ErrInjectableBase.code,
    )
    this.name = 'ErrInjectableBase'
  }
}

/**
 * Thrown when a class carries binding decorators, such as `@Named`, but none that registers it, such as `@Injectable`.
 */
export class ErrOrphanedBindingConfig extends CaffeineIoCError {
  constructor(key: InjectionToken) {
    super(
      errMessage(
        `Found binding configuration for "${keyStr(key)}" but the type is not decorated with one of: @Injectable, @Extends`,
      )
        .reference('@caffeinejs/di', ErrOrphanedBindingConfig)
        .build(),
      'ERR_ORPHANED_BINDING_CONFIG',
    )
    this.name = 'ErrOrphanedBindingConfig'
  }
}

/** Thrown when several bindings of one key are primary. */
export class ErrMultiplePrimary extends CaffeineIoCError {
  constructor(key: InjectionToken | Identifier) {
    super(
      errMessage(
        `Found multiple primary bindings for key "${keyStr(key)}": only one primary is allowed unless conditions reduce the candidates to exactly one`,
      )
        .solutions(
          `Use @Conditional to ensure only one primary injectable is active at a time`,
          `Leave only one injectable decorated with @Primary()`,
        )
        .reference('@caffeinejs/di', ErrMultiplePrimary)
        .build(),
      'ERR_MULTIPLE_PRIMARY_SAME_COMPONENT',
    )
    this.name = 'ErrMultiplePrimary'
  }
}

/** Thrown when a scope cannot do what it is asked, such as opening a request scope inside another. */
export class ErrIllegalScopeState extends CaffeineIoCError {
  constructor(message: string) {
    super(message, 'ERR_ILLEGAL_SCOPE_STATE')
    this.name = 'ErrIllegalScopeState'
  }
}

/** Thrown when `refresher.refresh(binding)` is given a binding that is not refresh scoped. */
export class ErrNotRefreshable extends CaffeineIoCError {
  constructor(name: string) {
    super(
      errMessage(`Cannot refresh "${name}": it is not refresh-scoped`)
        .solutions(`Give it the refresh scope: ".lifetime(Scopes.REFRESH)" or "@Lifetime(Scopes.REFRESH)"`)
        .reference('@caffeinejs/di', ErrNotRefreshable)
        .build(),
      'ERR_NOT_REFRESHABLE',
    )
    this.name = 'ErrNotRefreshable'
  }
}

/** Thrown when a component is resolved outside of its scope, such as a request-scoped one with no request open. */
export class ErrOutOfScope extends CaffeineIoCError {
  constructor(message: string) {
    super(message, 'ERR_OUT_OF_SCOPE')
    this.name = 'ErrOutOfScope'
  }
}

/** Thrown when a `@Configuration` class and one of its `@Provides` methods name different scopes. */
export class ErrScopeMismatchInConfiguration extends CaffeineIoCError {
  constructor(className: string, methodName: string, configScopeID: Identifier, methodScopeID: Identifier) {
    super(
      errMessage(
        `Cannot configure provider "${methodName}" in "${className}": the @Configuration class declares scope "${String(configScopeID)}" but the method declares scope "${String(methodScopeID)}"`,
      )
        .solutions(
          `Remove the scope configuration from the "${methodName}" method and let the @Configuration class scope apply to all provided components`,
          `Remove the scope from @Configuration and decorate each @Provides method individually with @Lifetime()`,
        )
        .reference('@caffeinejs/di', ErrScopeMismatchInConfiguration)
        .build(),
      'ERR_SCOPE_MISMATCH_IN_CONFIGURATION',
    )
    this.name = 'ErrScopeMismatchInConfiguration'
  }
}

/** Thrown when an injection names a resolver that is not registered. */
export class ErrUnknownResolver extends CaffeineIoCError {
  constructor(name: symbol) {
    super(
      errMessage(
        `Cannot resolve injection: resolver "${name.description ?? String(name)}" is not registered: use bindResolver() to register it`,
      )
        .reference('@caffeinejs/di', ErrUnknownResolver)
        .build(),
      'ERR_UNKNOWN_RESOLVER',
    )
    this.name = 'ErrUnknownResolver'
  }
}

/** Thrown by `bindResolver()` for a name that is already registered. */
export class ErrResolverAlreadyRegistered extends CaffeineIoCError {
  constructor(name: symbol) {
    super(
      errMessage(`Resolver "${name.description ?? String(name)}" is already registered`)
        .reference('@caffeinejs/di', ErrResolverAlreadyRegistered)
        .build(),
      'ERR_RESOLVER_ALREADY_REGISTERED',
    )
    this.name = 'ErrResolverAlreadyRegistered'
  }
}

/** Thrown when an injection names two resolvers that both decide its value, such as an array and a map. */
export class ErrConflictingResolvers extends CaffeineIoCError {
  constructor(first: symbol, second: symbol) {
    super(
      errMessage(
        `Cannot compose injection resolvers "${first.description ?? String(first)}" and "${second.description ?? String(second)}": both decide what the injection resolves to`,
      )
        .solutions(
          `Keep only one of them`,
          `Resolvers that transform or wrap, such as ordered and provide, compose with any of them`,
        )
        .reference('@caffeinejs/di', ErrConflictingResolvers)
        .build(),
      'ERR_CONFLICTING_RESOLVERS',
    )
    this.name = 'ErrConflictingResolvers'
  }
}

/** Thrown when an injection has no key, often because a circular import left it `undefined`. */
export class ErrMissingInjectionKey extends CaffeineIoCError {
  constructor(message: string) {
    super(message, 'ERR_MISSING_INJECTION_KEY')
    this.name = 'ErrMissingInjectionKey'
  }
}

/** Thrown when values are read but none were bound with `bindConfig()` or `bindScopedConfig()`. */
export class ErrNoValuesProvider extends CaffeineIoCError {
  constructor(context?: string, binder: 'bindConfig' | 'bindScopedConfig' = 'bindConfig') {
    super(
      errMessage(
        `Cannot read values: no values are bound — call ${binder}() before init()` +
          (context === undefined ? '' : `\n${context}`),
      )
        .reference('@caffeinejs/di', ErrNoValuesProvider)
        .build(),
      'ERR_NO_VALUES_PROVIDER',
    )
    this.name = 'ErrNoValuesProvider'
  }
}

/** Thrown when the container's state does not permit an operation, such as `get()` before `init()`. */
export class ErrInvalidContainerState extends CaffeineIoCError {
  constructor(message: string) {
    super(message, 'ERR_INVALID_CONTAINER_STATE')
    this.name = 'ErrInvalidContainerState'
  }
}

/** Thrown when the container compiles and injections cannot be resolved, reporting all of them at once. */
export class ErrUnresolvableDependencies extends CaffeineIoCError {
  /**
   * @param issues - One line for each injection, naming what is missing and the component that requires it.
   * @param errors - What each injection failed with, in the order of `issues`, such as
   * {@link ErrNoResolutionForKey} or the error a custom resolver threw.
   */
  constructor(
    readonly issues: string[],
    readonly errors: unknown[],
  ) {
    super(
      errMessage(
        `Found ${issues.length} unresolvable ${issues.length === 1 ? 'dependency' : 'dependencies'}: ${issues.join('\n')}`,
      )
        .solutions('Bind each missing key, or inject it with $i.optional(key) when it may be absent')
        .reference('@caffeinejs/di', ErrUnresolvableDependencies)
        .build(),
      'ERR_UNRESOLVABLE_DEPENDENCIES',
    )
    this.name = 'ErrUnresolvableDependencies'
  }
}

/** Thrown when the `@Configuration` class of a provided component is not registered. */
export class ErrConfigurationBindingNotFound extends CaffeineIoCError {
  constructor(target: Ctor) {
    super(
      errMessage(`Configuration binding not found for "${target.name}"`)
        .reference('@caffeinejs/di', ErrConfigurationBindingNotFound)
        .build(),
      'ERR_CONFIGURATION_BINDING_NOT_FOUND',
    )
    this.name = 'ErrConfigurationBindingNotFound'
  }
}

/** Thrown when components depend on each other in a cycle. */
export class ErrCircularDependency extends CaffeineIoCError {
  constructor(cycle: string) {
    super(
      errMessage(`Cannot initialize: circular dependency detected: ${cycle}`)
        .reference('@caffeinejs/di', ErrCircularDependency)
        .build(),
      'ERR_CIRCULAR_DEPENDENCY',
    )
    this.name = 'ErrCircularDependency'
  }
}

/** Thrown when the `present()` or `missing()` conditions of several bindings wait for each other. */
export class ErrCircularCondition extends CaffeineIoCError {
  constructor(waits: string[]) {
    super(
      errMessage(`Cannot decide the conditions of bindings that wait for each other: ${waits.join('; ')}`)
        .solutions(
          `Bind the key yourself: a condition never waits on a key a registered binding answers to`,
          `Drop one of the present() or missing() conditions in the cycle`,
        )
        .reference('@caffeinejs/di', ErrCircularCondition)
        .build(),
      'ERR_CIRCULAR_CONDITION',
    )
    this.name = 'ErrCircularCondition'
  }
}

/** Thrown when a component depends on one whose scope the `checks.scopes` option refuses. */
export class ErrScopeMismatch extends CaffeineIoCError {
  constructor(readonly violations: string[]) {
    super(
      errMessage(
        `Scope check detected ${violations.length} violation(s)\n\n` + violations.map(v => `  - ${v}`).join('\n'),
      )
        .solutions(
          'Use $i.provide(key) injection function and declare the parameter as Provider<T> to inject different-scoped dependencies',
          'Or align the scopes: make the dependency use the same scope as the consumer',
          "Or disable scope checks with { checks: { scopes: 'off' } } in the container options",
        )
        .reference('@caffeinejs/di', ErrScopeMismatch)
        .build(),
      'ERR_SCOPE_MISMATCH',
    )
    this.name = 'ErrScopeMismatch'
  }
}

/** Thrown when something needs the container's context storage, such as a request scope, and it has none. */
export class ErrNoContextStorage extends CaffeineIoCError {
  /** @param action - What could not be done, such as `open a request scope`. */
  constructor(action: string) {
    super(
      errMessage(`Cannot ${action}: no context storage is bound`)
        .solutions(
          'Bind one before init() with container.bindContextStorage(storage)',
          'Register a factory before constructing the container with bindContextStorageFactory(factory)',
        )
        .reference('@caffeinejs/di', ErrNoContextStorage)
        .build(),
      'ERR_NO_CONTEXT_STORAGE',
    )
    this.name = 'ErrNoContextStorage'
  }
}
