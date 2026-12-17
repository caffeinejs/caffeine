import { CaffeineIoC, ErrCircularDependency, ErrScopeMismatch, Scopes } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../../../application.js'
import { authentication } from '../../../core/security/security.js'
import {
  AuthenticateResult,
  AuthorizationBuilder,
  AuthorizationService,
  AuthzRequirementHandler,
  BaseAuthenticationHandler,
  ErrAuthzPolicyEmpty,
  type AuthzRequirement,
  Authentication,
  Authorization,
  Router,
} from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'

/**
 * What the authorization builder refuses. No controller is declared here, routers only: a controller registers
 * into a process-global registry, and these applications are built to fail.
 */

describe('AuthorizationBuilder — a policy with no requirement', () => {
  // Satisfied by every caller, the anonymous one included: it reads as a rule and enforces nothing.
  it('refuses one registered by name, with a builder that added nothing', () => {
    expect(() => new AuthorizationBuilder().addPolicy('nothing', () => undefined)).toThrow(ErrAuthzPolicyEmpty)
    expect(() => new AuthorizationBuilder().addPolicy('nothing', () => undefined)).toThrow(/"nothing"/)
  })

  it('refuses one handed over already built', () => {
    expect(() => new AuthorizationBuilder().addPolicy({ name: 'nothing', requirements: [] })).toThrow(
      ErrAuthzPolicyEmpty,
    )
  })

  it('refuses one as the policy a bare @Authorize stands for', () => {
    const builder = new AuthorizationBuilder()

    expect(() => builder.authorizeDecoratorDefaultPolicy(() => undefined)).toThrow(ErrAuthzPolicyEmpty)
    expect(() => builder.authorizeDecoratorDefaultPolicy({ name: '', requirements: [] })).toThrow(ErrAuthzPolicyEmpty)
  })

  it('refuses one as the fallback policy', () => {
    const builder = new AuthorizationBuilder()

    expect(() => builder.fallbackPolicy(() => undefined)).toThrow(ErrAuthzPolicyEmpty)
    expect(() => builder.fallbackPolicy({ name: '', requirements: [] })).toThrow(ErrAuthzPolicyEmpty)
  })

  it('accepts a policy with a single requirement', () => {
    const builder = new AuthorizationBuilder()

    expect(() => builder.addPolicy('signed-in', p => p.requireAuthenticated())).not.toThrow()
    expect(() => builder.fallbackPolicy(p => p.requireAuthenticated())).not.toThrow()
  })
})

describe('AuthorizationBuilder — two handlers for one requirement kind', () => {
  class NeverAuthenticates extends BaseAuthenticationHandler<object> {
    constructor() {
      super({})
    }

    authenticate(): Promise<AuthenticateResult> {
      return Promise.resolve(AuthenticateResult.none())
    }
  }

  // Claims the kind the built-in role handler owns. Which of the two would evaluate `@Roles` was decided by
  // the order the container listed them in.
  class AdmitsEveryRole extends AuthzRequirementHandler<AuthzRequirement> {
    get kind(): string {
      return 'role'
    }

    handle() {
      return { ok: true }
    }
  }

  it('refuses to start rather than let binding order pick one', async () => {
    const container = new CaffeineIoC()
    container.bind(AdmitsEveryRole, t => t.toSelf().lifetime(Scopes.SINGLETON).extends(AuthzRequirementHandler))

    const app = createWebApplication({ adapter: adapter(), container })
      .install(Authentication(auth => auth.addStrategy('Never', new NeverAuthenticates())))
      .use(authentication())
      .mount(new Router('/admin').authorize({ roles: ['admin'] }).get('/', () => ({ ok: true })))

    await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_AUTHZ_REQUIREMENT_HANDLER_DUPLICATE' })
  })
})

describe('AuthorizationBuilder — a requirement handler the service cannot hold', () => {
  class OwnsDocument extends AuthzRequirementHandler<AuthzRequirement> {
    get kind(): string {
      return 'owns-document'
    }

    handle() {
      return { ok: true }
    }
  }

  // The handlers are collected once, into a singleton: a transient one would live as long as the process.
  it('refuses to start with a transient handler', async () => {
    const container = new CaffeineIoC()
    container.bind(OwnsDocument, t => t.toSelf().lifetime(Scopes.TRANSIENT).extends(AuthzRequirementHandler))
    const app = createWebApplication({ adapter: adapter(), container }).install(Authorization())

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrScopeMismatch)
  })

  it('refuses to start with a handler that injects the service built from it', async () => {
    class AsksTheService extends OwnsDocument {
      constructor(readonly service: AuthorizationService) {
        super()
      }
    }
    const container = new CaffeineIoC()
    container.bind(AsksTheService, t =>
      t.toSelf([AuthorizationService]).lifetime(Scopes.SINGLETON).extends(AuthzRequirementHandler),
    )
    const app = createWebApplication({ adapter: adapter(), container }).install(Authorization())

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrCircularDependency)
  })
})
