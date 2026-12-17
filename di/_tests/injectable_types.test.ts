import { $aop, $i, Aspect, Configuration, Inject, Injectable, Provides, token } from '../index.js'
import type { Provider } from '../provider.js'

class Repo {
  find(): string {
    return 'row'
  }
}

class Logger {
  log(message: string): void {
    void message
  }
}

/**
 * Compile-time contract of `@Injectable` dependency lists. Never called: the assertions are the
 * `@ts-expect-error` comments, which fail the build if the error they mark stops happening.
 */
function injectableTupleTypeChecks(): void {
  @Injectable()
  class NoArgs {}

  @Injectable([Repo, Logger])
  class Ok {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  // @ts-expect-error dependencies are checked by position, not as a set
  @Injectable([Logger, Repo])
  class Swapped {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  // @ts-expect-error one injection for a two-parameter constructor
  @Injectable([Repo])
  class Short {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  @Injectable([Repo, $i.optional(Logger)])
  class OptionalOk {
    constructor(
      readonly repo: Repo,
      readonly logger?: Logger,
    ) {}
  }

  // @ts-expect-error optional injection does not satisfy a required parameter
  @Injectable([Repo, $i.optional(Logger)])
  class OptionalOnRequired {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  // @ts-expect-error a collection injection does not satisfy a single-instance parameter
  @Injectable([Repo, $i.allOf(Logger)])
  class AllOfOnSingle {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  // @ts-expect-error a provider injection does not satisfy a single-instance parameter
  @Injectable([Repo, $i.provide(Logger)])
  class ProvideOnInstance {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  @Injectable([Logger, $i.provide(Repo)])
  class ProvideOk {
    constructor(
      readonly logger: Logger,
      readonly repo: Provider<Repo>,
    ) {}
  }

  const kLabel = Symbol('label')

  @Injectable([$i.labeled<Repo>(kLabel), $i.provide($i.labeled<Logger>(kLabel))])
  class LabeledOk {
    constructor(
      readonly repos: Repo[],
      readonly loggers: Provider<Logger[]>,
    ) {}
  }

  // @ts-expect-error a labeled injection does not satisfy a single-instance parameter
  @Injectable([$i.labeled<Repo>(kLabel)])
  class LabeledOnSingle {
    constructor(readonly repo: Repo) {}
  }

  const kSvc = token<Ok>(Symbol('svc'))

  // @ts-expect-error the token's value type has to match the class it is attached to
  @Injectable(kSvc)
  class NamedNoArgs {}

  @Injectable(kSvc, [Repo, Logger])
  class NamedWithDeps {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  // An optional parameter needs no dependency.
  @Injectable()
  class OptionalParameter {
    constructor(readonly limit?: number) {}
  }

  // @ts-expect-error the constructor takes a parameter that no dependency fills
  @Injectable()
  class Forgotten {
    constructor(readonly repo: Repo) {}
  }

  // @ts-expect-error an empty list does not fill the constructor's parameter
  @Injectable([])
  class EmptyList {
    constructor(readonly repo: Repo) {}
  }

  // @ts-expect-error a token alone does not fill the constructor's parameters
  @Injectable(kSvc)
  class NamedForgotten {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  // @ts-expect-error dependencies are checked by position next to a token too
  @Injectable(kSvc, [Logger, Repo])
  class NamedSwapped {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  void NoArgs
  void Ok
  void Swapped
  void Short
  void OptionalOk
  void OptionalOnRequired
  void AllOfOnSingle
  void LabeledOk
  void LabeledOnSingle
  void ProvideOnInstance
  void ProvideOk
  void NamedNoArgs
  void NamedWithDeps
  void OptionalParameter
  void Forgotten
  void EmptyList
  void NamedForgotten
  void NamedSwapped
}

void injectableTupleTypeChecks

/**
 * Compile-time contract of the remaining decorator paths: `@Provides`, `@Configuration`, `@Aspect` and
 * `@Inject`. Same rules as `@Injectable` — one injection per parameter, checked by position and arity — plus
 * the key-to-member relation, which is what stops a token being attached to something it does not name.
 */
function decoratorDependencyTypeChecks(): void {
  const kMsg = token<string>(Symbol('msg'))

  @Configuration([Repo, Logger])
  class ConfOk {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}

    @Provides(kMsg)
    msg(): string {
      return 'hello'
    }

    @Provides(Repo, [Logger])
    repoFrom(logger: Logger): Repo {
      void logger
      return new Repo()
    }
  }

  // @ts-expect-error dependencies are checked by position: the list does not match the constructor
  @Configuration([Logger, Repo])
  class ConfSwapped {
    constructor(
      readonly repo: Repo,
      readonly logger: Logger,
    ) {}
  }

  // @ts-expect-error the constructor takes a parameter that no dependency fills
  @Configuration()
  class ConfForgotten {
    constructor(readonly repo: Repo) {}
  }

  @Aspect([$aop.forClass(Repo)])
  class AspectNoArgs {}

  @Aspect([$aop.forClass(Repo)], [Logger])
  class AspectOk {
    constructor(readonly logger: Logger) {}
  }

  @Aspect(p => [p.forClass(Repo)], [Logger])
  class AspectBuilderOk {
    constructor(readonly logger: Logger) {}
  }

  // @ts-expect-error the constructor takes a parameter that no dependency fills
  @Aspect([$aop.forClass(Repo)])
  class AspectForgotten {
    constructor(readonly logger: Logger) {}
  }

  // @ts-expect-error the constructor takes a parameter that no dependency fills
  @Aspect(p => [p.forClass(Repo)])
  class AspectBuilderForgotten {
    constructor(readonly logger: Logger) {}
  }

  // @ts-expect-error naming the dependency tuple does not replace the list
  @Aspect<[Logger]>([$aop.forClass(Repo)])
  class AspectNamedForgotten {
    constructor(readonly logger: Logger) {}
  }

  // @ts-expect-error naming the dependency tuple does not replace the list
  @Aspect<[Logger]>(p => [p.forClass(Repo)])
  class AspectBuilderNamedForgotten {
    constructor(readonly logger: Logger) {}
  }

  // @ts-expect-error the dependency is not of the parameter's type
  @Aspect([$aop.forClass(Repo)], [Repo])
  class AspectMismatch {
    constructor(readonly logger: Logger) {}
  }

  class ProvidesMismatch {
    // @ts-expect-error the method's return type has to match the key it is provided under
    @Provides(kMsg)
    notAString(): number {
      return 1
    }
  }

  class ProvidesBadDeps {
    // @ts-expect-error one injection for a two-parameter method
    @Provides(Repo, [Logger])
    twoParams(logger: Logger, repo: Repo): Repo {
      void logger
      void repo
      return new Repo()
    }
  }

  class InjectMismatch {
    // @ts-expect-error the key's value type has to match the field it is injected into
    @Inject(kMsg)
    repo!: Repo

    @Inject(kMsg)
    msg!: string

    // @ts-expect-error @Inject does not apply to methods
    @Inject([Repo])
    setBoth(repo: Repo, logger: Logger): void {
      void repo
      void logger
    }
  }

  void ConfOk
  void ConfSwapped
  void ConfForgotten
  void AspectNoArgs
  void AspectOk
  void AspectBuilderOk
  void AspectForgotten
  void AspectBuilderForgotten
  void AspectNamedForgotten
  void AspectBuilderNamedForgotten
  void AspectMismatch
  void ProvidesMismatch
  void ProvidesBadDeps
  void InjectMismatch
}

void decoratorDependencyTypeChecks
