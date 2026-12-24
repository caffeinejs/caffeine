import { ErrGuardConfiguration } from '@caffeinejs/application/framework'
import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC, ErrInvalidDecorator, Injectable, Lifetime, Scopes, reflect, token } from '@caffeinejs/di'
import { beforeEach, describe, it, expect } from 'vitest'

import { createWebApplication } from '../../application.js'
import {
  Catch,
  Claim,
  Controller,
  ErrHTTPUnauthorized,
  ErrorHandler,
  Get,
  Guard,
  Identity,
  Post,
  Principal,
  Router,
  UseGuards,
  type ActionResult,
  type AnyRouter,
  GuardResult,
  type IContext,
  type WebApplication,
  Guards,
} from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import type { GuardInput, GuardReturn } from './guard.js'

// What the framework adds to every problem it sends. The values are pinned where they are what a test is about.
const STAMPED = { correlation_id: expect.any(String), timestamp: expect.any(String) }

function buildApp() {
  return createWebApplication({ adapter: adapter() })
}

describe('guard', () => {
  @Injectable()
  class AllowGuard implements Guard {
    guard(): boolean {
      return true
    }
  }

  @Injectable()
  class DenyGuard implements Guard {
    guard(): boolean {
      return false
    }
  }

  @Injectable()
  class ResultAllowGuard implements Guard {
    guard(): GuardResult {
      return { ok: true, reason: 'ignored' }
    }
  }

  @Injectable()
  class ResultDenyGuard implements Guard {
    guard(): GuardResult {
      return { ok: false, reason: 'nope' }
    }
  }

  @Injectable()
  class AsyncAllowGuard implements Guard {
    guard(): Promise<boolean> {
      return Promise.resolve(true)
    }
  }

  @Injectable()
  class AsyncDenyGuard implements Guard {
    guard(): Promise<boolean> {
      return Promise.resolve(false)
    }
  }

  @Injectable()
  class AsyncResultDenyGuard implements Guard {
    guard(): Promise<GuardResult> {
      return Promise.resolve({ ok: false, reason: 'later' })
    }
  }

  @Controller('/guard-allow')
  class AllowController {
    @UseGuards(AllowGuard)
    @Get('/')
    ok() {
      return { ok: true }
    }

    @UseGuards(ResultAllowGuard)
    @Get('/result')
    resultOk() {
      return { ok: true }
    }

    @UseGuards(AsyncAllowGuard)
    @Get('/async')
    asyncOk() {
      return { ok: true }
    }
  }

  @Controller('/guard-deny')
  class DenyController {
    @UseGuards(DenyGuard)
    @Get('/')
    never() {
      return { ok: true }
    }

    @UseGuards(ResultDenyGuard)
    @Get('/result')
    resultNever() {
      return { ok: true }
    }

    @UseGuards(AsyncDenyGuard)
    @Get('/async')
    asyncNever() {
      return { ok: true }
    }

    @UseGuards(AsyncResultDenyGuard)
    @Get('/async-result')
    asyncResultNever() {
      return { ok: true }
    }
  }

  void [
    AllowGuard,
    DenyGuard,
    ResultAllowGuard,
    ResultDenyGuard,
    AsyncAllowGuard,
    AsyncDenyGuard,
    AsyncResultDenyGuard,
    AllowController,
    DenyController,
  ]

  it('allows a boolean true', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/guard-allow')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })

    await built.close()
  })

  it('allows GuardResult.ok true and ignores reason', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/guard-allow/result')
    expect(res.status).toBe(200)

    await built.close()
  })

  it('allows a Promise of true', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/guard-allow/async')
    expect(res.status).toBe(200)

    await built.close()
  })

  it('denies a boolean false', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/guard-deny')
    expect(res.status).toBe(403)

    await built.close()
  })

  it('denies GuardResult.ok false', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/guard-deny/result')
    expect(res.status).toBe(403)

    await built.close()
  })

  it('denies a Promise of false', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/guard-deny/async')
    expect(res.status).toBe(403)

    await built.close()
  })

  it('denies a Promise of GuardResult.ok false', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/guard-deny/async-result')
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ detail: 'later' })

    await built.close()
  })
})

describe('use_guards', () => {
  const order: string[] = []

  @Injectable()
  class GlobalGuard implements Guard {
    guard(): boolean {
      order.push('global')
      return true
    }
  }

  @Injectable()
  class ControllerGuard implements Guard {
    guard(): boolean {
      order.push('controller')
      return true
    }
  }

  @Injectable()
  class MethodGuard implements Guard {
    guard(): boolean {
      order.push('method')
      return true
    }
  }

  @Injectable()
  class FirstGuard implements Guard {
    guard(): boolean {
      order.push('first')
      return true
    }
  }

  @Injectable()
  class AsyncFirstGuard implements Guard {
    guard(): Promise<boolean> {
      order.push('async')
      return Promise.resolve(true)
    }
  }

  @Injectable()
  class OrderedDenyGuard implements Guard {
    guard(): boolean {
      order.push('deny')
      return false
    }
  }

  @Injectable()
  class UnreachedGuard implements Guard {
    guard(): boolean {
      order.push('unreached')
      return true
    }
  }

  @Injectable()
  class RepeatedGuard implements Guard {
    guard(): boolean {
      order.push('repeated')
      return true
    }
  }

  @UseGuards(ControllerGuard)
  @Controller('/use-guards')
  class UseGuardsController {
    @UseGuards(MethodGuard)
    @Get('/both')
    both() {
      return { ok: true }
    }
  }

  @UseGuards(RepeatedGuard)
  @Controller('/use-guards-repeated')
  class UseGuardsRepeatedController {
    @UseGuards(RepeatedGuard, MethodGuard)
    @Get('/')
    once() {
      return { ok: true }
    }
  }

  @Controller('/use-guards-multi')
  class UseGuardsMultiController {
    @UseGuards(FirstGuard, OrderedDenyGuard, UnreachedGuard)
    @Get('/multi')
    multi() {
      return { ok: true }
    }

    @UseGuards(AsyncFirstGuard, OrderedDenyGuard, UnreachedGuard)
    @Get('/after-async')
    afterAsync() {
      return { ok: true }
    }
  }

  void [
    GlobalGuard,
    ControllerGuard,
    MethodGuard,
    FirstGuard,
    AsyncFirstGuard,
    OrderedDenyGuard,
    UnreachedGuard,
    RepeatedGuard,
    UseGuardsController,
    UseGuardsMultiController,
    UseGuardsRepeatedController,
  ]

  it('runs global, then controller, then method', async () => {
    order.length = 0
    const app = createWebApplication({ adapter: adapter() }).install(Guards(g => g.global(GlobalGuard)))
    await app.bootstrap()

    const res = await app.request('/use-guards/both')
    expect(res.status).toBe(200)
    expect(order).toEqual(['global', 'controller', 'method'])

    await app.close()
  })

  it('runs multiple method guards in declaration order and stops at the first denial', async () => {
    order.length = 0
    const app = buildApp()
    await app.bootstrap()

    const res = await app.request('/use-guards-multi/multi')
    expect(res.status).toBe(403)
    expect(order).toEqual(['first', 'deny'])

    await app.close()
  })

  it('runs a guard listed at several levels once, at its first position', async () => {
    order.length = 0
    const app = createWebApplication({ adapter: adapter() }).install(Guards(g => g.global(RepeatedGuard)))
    await app.bootstrap()

    const res = await app.request('/use-guards-repeated')
    expect(res.status).toBe(200)
    expect(order).toEqual(['repeated', 'method'])

    await app.close()
  })

  it('carries on to the next guard after an async one, and still stops at the first denial', async () => {
    order.length = 0
    const app = buildApp()
    await app.bootstrap()

    const res = await app.request('/use-guards-multi/after-async')
    expect(res.status).toBe(403)
    expect(order).toEqual(['async', 'deny'])

    await app.close()
  })

  it('rejects an empty @UseGuards() at decoration time', () => {
    expect(() => UseGuards()).toThrow(ErrInvalidDecorator)
  })
})

describe('builder', () => {
  @Injectable()
  class ListedGuard implements Guard {
    guard(): boolean {
      return true
    }
  }

  @Injectable()
  class NotAGuard {
    ping() {
      return true
    }
  }

  @Controller('/builder-ok')
  class BuilderOkController {
    @Get('/')
    ok() {
      return { ok: true }
    }
  }

  @Controller('/builder-use')
  class BuilderUseController {
    @UseGuards(ListedGuard)
    @Get('/')
    ok() {
      return { ok: true }
    }
  }

  void [ListedGuard, NotAGuard, BuilderOkController, BuilderUseController]

  it('runs a global guard listed by InjectionToken on every route', async () => {
    const app = createWebApplication({ adapter: adapter() }).install(Guards(g => g.global(ListedGuard)))
    await app.bootstrap()

    const res = await app.request('/builder-ok')
    expect(res.status).toBe(200)

    await app.close()
  })

  it('does not require .install(Guards()) for @UseGuards on a controller', async () => {
    const app = buildApp()
    await app.bootstrap()

    const res = await app.request('/builder-use')
    expect(res.status).toBe(200)

    await app.close()
  })

  it('rejects a missing InjectionToken at start-up', async () => {
    const kMissing = token<Guard>(Symbol('missing-guard'))
    const app = createWebApplication({ adapter: adapter() }).install(Guards(g => g.global(kMissing)))

    await expect(app.bootstrap()).rejects.toThrow(ErrGuardConfiguration)
  })

  it('rejects an InjectionToken that is not a Guard at start-up', async () => {
    const app = createWebApplication({ adapter: adapter() }).install(Guards(g => g.global(NotAGuard as never)))

    await expect(app.bootstrap()).rejects.toThrow(ErrGuardConfiguration)
  })

  it('accepts an abstract key bound to a factory, whose prototype carries no "guard" method', async () => {
    abstract class AuditGuard implements Guard {
      abstract guard(): boolean
    }

    class DenyingAudit extends AuditGuard {
      guard(): boolean {
        return false
      }
    }

    // Declared on a router rather than a controller: a `@Controller` would register globally and the rest of
    // the file builds containers this binding is absent from.
    const container = new CaffeineIoC()
    container.bind(AuditGuard, t => t.toFactory(() => new DenyingAudit()))

    const router = new Router('/abstract-guard').guards([AuditGuard])
    router.get('/').handler(() => ({ ok: true }))

    const app = createWebApplication({ adapter: adapter(), container }).mount(router) as WebApplication
    await app.bootstrap()

    const res = await app.request('/abstract-guard')
    expect(res.status).toBe(403)

    await app.close()
  })
})

describe('denial', () => {
  @Injectable()
  class FalseGuard implements Guard {
    guard(): boolean {
      return false
    }
  }

  @Injectable()
  class ReasonGuard implements Guard {
    guard(): GuardResult {
      return { ok: false, reason: 'token expired' }
    }
  }

  @Injectable()
  class UnauthorizedGuard implements Guard {
    guard(): never {
      throw new ErrHTTPUnauthorized()
    }
  }

  @Injectable()
  class UnauthenticatedGuard implements Guard {
    guard(): GuardResult {
      return GuardResult.unauthenticated('session expired')
    }
  }

  @Injectable()
  class UnauthenticatedNoReasonGuard implements Guard {
    guard(): Promise<GuardResult> {
      return Promise.resolve(GuardResult.unauthenticated(''))
    }
  }

  @Injectable()
  class FaultyGuard implements Guard {
    guard(): Promise<boolean> {
      return Promise.reject()
    }
  }

  @Catch(ErrHTTPUnauthorized)
  class UnauthorizedCatch implements ErrorHandler<ErrHTTPUnauthorized> {
    handle(ctx: IContext, error: ErrHTTPUnauthorized): ActionResult {
      ctx.status(401)
      return { caught: true, message: error.message }
    }
  }

  @Controller('/denial')
  class DenialController {
    @UseGuards(FalseGuard)
    @Get('/false')
    byFalse() {
      return { ok: true }
    }

    @UseGuards(ReasonGuard)
    @Get('/reason')
    byReason() {
      return { ok: true }
    }

    @UseGuards(UnauthorizedGuard)
    @Get('/401')
    byThrow() {
      return { ok: true }
    }

    @UseGuards(UnauthenticatedGuard)
    @Get('/unauthenticated')
    byUnauthenticated() {
      return { ok: true }
    }

    @UseGuards(UnauthenticatedNoReasonGuard)
    @Get('/unauthenticated-no-reason')
    byUnauthenticatedNoReason() {
      return { ok: true }
    }

    @UseGuards(FaultyGuard)
    @Get('/faulty')
    byFault() {
      return { ok: true }
    }
  }

  void [
    FalseGuard,
    ReasonGuard,
    UnauthorizedGuard,
    UnauthenticatedGuard,
    UnauthenticatedNoReasonGuard,
    FaultyGuard,
    DenialController,
  ]

  it('renders the default 403 problem for boolean false', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/denial/false')
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      type: 'about:blank',
      title: 'Forbidden',
      status: 403,
      detail: 'Resource forbidden',
      code: 'ERR_HTTP_FORBIDDEN',
      ...STAMPED,
    })

    await built.close()
  })

  it('uses the GuardResult reason as the 403 message', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/denial/reason')
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      type: 'about:blank',
      title: 'Forbidden',
      status: 403,
      detail: 'token expired',
      code: 'ERR_HTTP_FORBIDDEN',
      ...STAMPED,
    })

    await built.close()
  })

  it('answers GuardResult.unauthenticated with 401 rather than 403, and its reason', async () => {
    // A caller who is not signed in must be told to authenticate, not that they are not allowed.
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/denial/unauthenticated')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({
      type: 'about:blank',
      title: 'Unauthorized',
      status: 401,
      detail: 'session expired',
      code: 'ERR_HTTP_UNAUTHORIZED',
      ...STAMPED,
    })

    await built.close()
  })

  it('falls back to the default 401 message when GuardResult.unauthenticated names no reason', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/denial/unauthenticated-no-reason')
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ code: 'ERR_HTTP_UNAUTHORIZED', detail: 'Unauthorized' })

    await built.close()
  })

  it('lets GuardResult.unauthenticated reach @Catch as an ErrHTTPUnauthorized', async () => {
    const built = buildApp().errorHandling(e => e.globalHandlers(UnauthorizedCatch))
    await built.bootstrap()

    const res = await built.request('/denial/unauthenticated')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ caught: true, message: 'session expired' })

    await built.close()
  })

  it('lets a thrown ErrHTTPUnauthorized reach @Catch', async () => {
    const built = buildApp().errorHandling(e => e.globalHandlers(UnauthorizedCatch))
    await built.bootstrap()

    const res = await built.request('/denial/401')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ caught: true, message: 'Unauthorized' })

    await built.close()
  })

  it('does not serve the route when a guard fails without a reason', async () => {
    const built = buildApp()
    await built.bootstrap()

    const res = await built.request('/denial/faulty')
    expect(res.status).toBe(500)

    await built.close()
  })
})

describe('before_validation', () => {
  @Injectable()
  class HeaderGuard implements Guard {
    guard(input: GuardInput): boolean {
      const body = input.context.req.body() as { secret?: number } | undefined
      return body?.secret === 1 && input.context.req.header('x-token') === 'ok'
    }
  }

  const seen: unknown[] = []

  // Lets a request with the token through, as `HeaderGuard` does, and records the body it was handed.
  @Injectable()
  class RecordingGuard implements Guard {
    guard(input: GuardInput): boolean {
      seen.push(input.context.req.body())
      return input.context.req.header('x-token') === 'ok'
    }
  }

  @Controller('/before-validation')
  class BeforeValidationController {
    @UseGuards(HeaderGuard)
    @Post('/echo')
    echo() {
      return { ok: true }
    }

    @UseGuards(HeaderGuard)
    @Get('/ping')
    ping() {
      return { ok: true }
    }
  }

  void [HeaderGuard, RecordingGuard, BeforeValidationController]

  beforeEach(() => {
    seen.length = 0
  })

  const json = (body: string, headers: Record<string, string> = {}) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })

  // A guard decides who may ask, so it answers before a schema says what was wrong with the question.
  it('hands a guard the body as it was sent, and answers its denial over a failing schema', async () => {
    const router = new Router('/guarded-body').guards([RecordingGuard])
    router
      .post('/')
      .schema({ body: $t.Object({ n: $t.Integer() }) })
      .handler(() => 'ok')
    const app = buildApp().mount(router)
    await app.bootstrap()

    const res = await app.request('/guarded-body', json('{"n":"x"}'))

    expect(res.status).toBe(403)
    expect(seen).toEqual([{ n: 'x' }])

    await app.close()
  })

  it('hands a guard a raw stream, unread for the handler', async () => {
    const router = new Router('/guarded-stream').guards([RecordingGuard])
    router
      .post('/')
      .body('stream')
      .handler(async ctx => {
        const stream = ctx.req.body() as ReadableStream
        return { same: stream === seen[0], text: await new Response(stream).text() }
      })
    const app = buildApp().mount(router)
    await app.bootstrap()

    const res = await app.request('/guarded-stream', json('{"whole":true}', { 'x-token': 'ok' }))

    expect(seen[0]).toBeInstanceOf(ReadableStream)
    expect(await res.json()).toEqual({ same: true, text: '{"whole":true}' })

    await app.close()
  })

  it('answers a body it cannot parse before the guard runs', async () => {
    const router = new Router('/guarded-malformed').guards([RecordingGuard])
    router.post('/').handler(() => 'ok')
    const app = buildApp().mount(router)
    await app.bootstrap()

    const res = await app.request('/guarded-malformed', json('{"n":'))

    expect(res.status).toBe(400)
    expect(seen).toEqual([])

    await app.close()
  })

  it('runs once the body is parsed and can read headers', async () => {
    const app = buildApp()
    await app.bootstrap()

    const denied = await app.request('/before-validation/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 1 }),
    })
    expect(denied.status).toBe(403)

    const allowed = await app.request('/before-validation/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-token': 'ok' },
      body: JSON.stringify({ secret: 1 }),
    })
    expect(allowed.status).toBe(200)

    await app.close()
  })
})

describe('target', () => {
  let seen: GuardInput['target'] | undefined

  @Injectable()
  class RecordingGuard implements Guard {
    guard(input: GuardInput): boolean {
      seen = input.target
      return true
    }
  }

  @Controller('/target')
  class TargetController {
    @UseGuards(RecordingGuard)
    @Get('/one')
    one() {
      return { ok: true }
    }
  }

  void [RecordingGuard, TargetController]

  it('names the class and the handler the guard is running for', async () => {
    const app = buildApp()
    await app.bootstrap()

    const res = await app.request('/target/one')
    expect(res.status).toBe(200)
    expect(seen?.clazz).toBe(TargetController)
    expect(seen?.handler).toBe('one')

    await app.close()
  })
})

describe('authorization', () => {
  enum Role {
    User = 'user',
    Admin = 'admin',
  }

  const kRoles = Symbol('roles')

  function Roles(...roles: Role[]) {
    return (_target: unknown, context: ClassDecoratorContext | ClassMemberDecoratorContext) => {
      reflect.annotate(context, kRoles, roles)
    }
  }

  const users: Record<string, Role[]> = {
    user: [Role.User],
    admin: [Role.Admin],
  }

  @Injectable()
  class AuthGuard implements Guard {
    guard(input: GuardInput): boolean {
      const header = input.context.req.header('authorization')
      if (header == null || !header.startsWith('Bearer ')) {
        throw new ErrHTTPUnauthorized()
      }

      const token = header.slice('Bearer '.length)
      const roles = users[token]
      if (roles === undefined) {
        throw new ErrHTTPUnauthorized()
      }

      input.context.user = new Principal(true, new Identity('test', true, [new Claim('roles', roles, 'test')]))

      return true
    }
  }

  @Injectable()
  class RolesGuard implements Guard {
    guard(input: GuardInput): boolean {
      const clazz = input.target.clazz
      if (clazz === undefined) {
        return true
      }

      const required = reflect.effective<Role[]>(clazz, kRoles, input.target.handler)

      if (required === undefined) {
        return true
      }

      return required.some(role => input.context.user.isInRole(role))
    }
  }

  @Controller('/cats')
  class CatsController {
    @Get('/')
    list() {
      return { cats: [] }
    }

    @Roles(Role.Admin)
    @Post('/')
    create() {
      return { created: true }
    }
  }

  void [AuthGuard, RolesGuard, CatsController]

  async function ready() {
    const app = createWebApplication({ adapter: adapter() }).install(Guards(g => g.global(AuthGuard, RolesGuard)))
    await app.bootstrap()
    return app
  }

  it('rejects a missing token with 401', async () => {
    const app = await ready()

    const res = await app.request('/cats', { method: 'POST' })
    expect(res.status).toBe(401)

    await app.close()
  })

  it('rejects a user without the required role with 403', async () => {
    const app = await ready()

    const res = await app.request('/cats', {
      method: 'POST',
      headers: { authorization: 'Bearer user' },
    })
    expect(res.status).toBe(403)

    await app.close()
  })

  it('allows an admin to create', async () => {
    const app = await ready()

    const res = await app.request('/cats', {
      method: 'POST',
      headers: { authorization: 'Bearer admin' },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ created: true })

    await app.close()
  })

  it('allows any authenticated caller on a route with no @Roles', async () => {
    const app = await ready()

    const res = await app.request('/cats', {
      headers: { authorization: 'Bearer user' },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ cats: [] })

    await app.close()
  })
})

describe('scope', () => {
  let requestScoped = 0
  let singleton = 0

  @Injectable()
  @Lifetime(Scopes.REQUEST)
  class RequestGuard implements Guard {
    constructor() {
      requestScoped++
    }

    guard(): boolean {
      return true
    }
  }

  @Injectable()
  class SingletonGuard implements Guard {
    constructor() {
      singleton++
    }

    guard(): boolean {
      return true
    }
  }

  @Controller('/scope-req')
  class RequestScopeController {
    @UseGuards(RequestGuard)
    @Get('/')
    ok() {
      return { ok: true }
    }
  }

  @Controller('/scope-single')
  class SingletonScopeController {
    @UseGuards(SingletonGuard)
    @Get('/')
    ok() {
      return { ok: true }
    }
  }

  void [RequestGuard, SingletonGuard, RequestScopeController, SingletonScopeController]

  it('resolves a request-scoped guard per request', async () => {
    requestScoped = 0
    const app = buildApp()
    await app.bootstrap()

    await app.request('/scope-req')
    await app.request('/scope-req')
    expect(requestScoped).toBe(2)

    await app.close()
  })

  it('does not reconstruct a singleton guard per request', async () => {
    singleton = 0
    const app = buildApp()
    await app.bootstrap()

    const constructedAtReady = singleton
    expect(constructedAtReady).toBeGreaterThanOrEqual(1)

    await app.request('/scope-single')
    await app.request('/scope-single')
    expect(singleton).toBe(constructedAtReady)

    await app.close()
  })
})

describe('structural_guard', () => {
  // `Guard` is an interface: a class is a guard because it has a `guard()` method, not because it
  // extends a base. A class that never names `Guard` still compiles and runs.
  @Injectable()
  class BareGuard {
    guard(): boolean {
      return false
    }
  }

  @Controller('/bare-guard')
  class BareGuardController {
    @UseGuards(BareGuard)
    @Get('/')
    ok() {
      return { ok: true }
    }
  }

  void [BareGuard, BareGuardController]

  it('runs a guard class that does not declare "implements Guard"', async () => {
    const app = buildApp()
    await app.bootstrap()

    const res = await app.request('/bare-guard')
    expect(res.status).toBe(403)

    await app.close()
  })
})

describe('guard functions', () => {
  class Members {
    has(name: string | undefined): boolean {
      return name === 'ana'
    }
  }

  async function serve(router: AnyRouter, configure: (app: WebApplication) => unknown = () => undefined) {
    const app = buildApp().mount(router)
    configure(app)
    await app.bootstrap()
    return app
  }

  it.each<[string, () => GuardReturn, number]>([
    ['true', () => true, 200],
    ['a promise of true', () => Promise.resolve(true), 200],
    ['false', () => false, 403],
    ['a promise of false', () => Promise.resolve(false), 403],
    ['an unauthenticated result', () => GuardResult.unauthenticated('who are you'), 401],
    // A guard that forgets to return is not an allow.
    ['nothing', () => undefined as unknown as boolean, 500],
  ])('answers a function that returns %s', async (_name, guard, status) => {
    const app = await serve(new Router('/fn').guards([guard]).get('/', () => 'ok'))

    expect((await app.request('/fn')).status).toBe(status)

    await app.close()
  })

  it('hands the error handlers what a function throws', async () => {
    const failure = new ErrHTTPUnauthorized()
    const seen: unknown[] = []
    const router = new Router('/fn')
      .guards([
        () => {
          throw failure
        },
      ])
      .onError((_ctx, err) => void seen.push(err))
      .get('/', () => 'ok')
    const app = await serve(router)

    expect((await app.request('/fn')).status).toBe(401)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(failure)

    await app.close()
  })

  it('hands a function the injected dependencies and what .vars() computed', async () => {
    const router = new Router('/fn')
      .inject({ members: Members })
      .vars(ctx => ({ user: ctx.req.header('x-user') }))
      .guards([(ctx, { members }) => members.has(ctx.vars.user)])
      .get('/')
      .guards([(ctx, { members }) => members.has(ctx.vars.user)])
      .handler(() => 'ok')
    const app = await serve(router, a => a.container.bind(Members, t => t.toSelf()))

    expect((await app.request('/fn', { headers: { 'x-user': 'ana' } })).status).toBe(200)
    expect((await app.request('/fn', { headers: { 'x-user': 'bob' } })).status).toBe(403)

    await app.close()
  })

  it('runs from @UseGuards and Guards(), with no dependencies', async () => {
    const calls: unknown[][] = []
    const fromDecorator = (...args: unknown[]) => calls.push(['decorator', args.length, args[1]]) > 0
    const fromGlobal = (...args: unknown[]) => calls.push(['global', args.length, args[1]]) > 0

    @UseGuards(fromDecorator)
    @Controller('/fn-decorated')
    class FnController {
      @Get('/')
      ok() {
        return { ok: true }
      }
    }
    void [FnController]

    const app = buildApp().install(Guards(g => g.global(fromGlobal)))
    await app.bootstrap()

    expect((await app.request('/fn-decorated')).status).toBe(200)
    expect(calls).toEqual([
      ['global', 2, undefined],
      ['decorator', 2, undefined],
    ])

    await app.close()
  })

  it('runs a function listed on a router and on its route once', async () => {
    let calls = 0
    const guard = () => ++calls > 0
    const app = await serve(
      new Router('/fn')
        .guards([guard])
        .get('/')
        .guards([guard])
        .handler(() => 'ok'),
    )

    expect((await app.request('/fn')).status).toBe(200)
    expect(calls).toBe(1)

    await app.close()
  })

  // Another service under the same name is another check: skipping the second would let through what it refuses.
  it('runs a function listed twice each time when it is handed dependencies', async () => {
    const asked: string[] = []
    class Open {
      allows(): boolean {
        asked.push('open')
        return true
      }
    }
    class Closed {
      allows(): boolean {
        asked.push('closed')
        return false
      }
    }
    const guard = (_ctx: IContext, { repo }: { repo: { allows(): boolean } }) => repo.allows()
    const router = new Router('/fn')
      .inject({ repo: Open })
      .guards([guard])
      .get('/outer', () => 'ok')
      .get('/inner')
      .inject({ repo: Closed })
      .guards([guard])
      .handler(() => 'ok')
    const app = await serve(router, a => {
      a.container.bind(Open, t => t.toSelf())
      a.container.bind(Closed, t => t.toSelf())
    })

    expect((await app.request('/fn/outer')).status).toBe(200)
    expect(asked).toEqual(['open'])

    asked.length = 0
    expect((await app.request('/fn/inner')).status).toBe(403)
    expect(asked).toEqual(['open', 'closed'])

    await app.close()
  })

  it('hands a function what was injected before it, whatever is injected later under the same name', async () => {
    class A {
      readonly name = 'a'
    }
    class B {
      readonly name = 'b'
    }
    const seen: string[] = []
    const router = new Router('/fn')
      .inject({ repo: A })
      .guards([(_ctx, { repo }) => seen.push(`router ${repo.name}`) > 0])
      .inject({ repo: B })
      .get('/')
      .guards([(_ctx, { repo }) => seen.push(`route ${repo.name}`) > 0])
      .inject({ repo: A })
      .handler((_ctx, { repo }) => void seen.push(`handler ${repo.name}`))
    const app = await serve(router, a => {
      a.container.bind(A, t => t.toSelf())
      a.container.bind(B, t => t.toSelf())
    })

    await app.request('/fn')

    expect(seen).toEqual(['router a', 'route b', 'handler a'])

    await app.close()
  })

  // A service injected for later routes must not decide for an earlier one.
  it('does not let a service injected later decide for a route or a group opened before it', async () => {
    class Open {
      allows(): boolean {
        return true
      }
    }
    class Closed {
      allows(): boolean {
        return false
      }
    }
    const router = new Router('/fn')
      .inject({ gate: Closed })
      .get('/')
      .guards([(_ctx, { gate }) => gate.allows()])
      .handler(() => 'ok')
      .group('/nested', nested => nested.guards([(_ctx, { gate }) => gate.allows()]).get('/', () => 'ok'))
      .inject({ gate: Open })
      .get('/later')
      .guards([(_ctx, { gate }) => gate.allows()])
      .handler(() => 'ok')
    const app = await serve(router, a => {
      a.container.bind(Open, t => t.toSelf())
      a.container.bind(Closed, t => t.toSelf())
    })

    expect((await app.request('/fn')).status).toBe(403)
    expect((await app.request('/fn/nested')).status).toBe(403)
    expect((await app.request('/fn/later')).status).toBe(200)

    await app.close()
  })

  it('runs a function handed dependencies once for every route under its router, however the route got there', async () => {
    let calls = 0
    const router = new Router('/fn')
      .use(({ server }) => void server.mount(new Router('/plugin').get('/', () => 'ok')))
      .inject({ members: Members })
      .guards([(ctx, { members }) => ++calls > 0 && members.has(ctx.req.header('x-user'))])
      .group('/nested', nested => nested.get('/', () => 'ok'))
      .mount(new Router('/mounted').get('/', () => 'ok'))
      .get('/', () => 'ok')
    const app = await serve(router, a => {
      a.container.bind(Members, t => t.toSelf())
      a.onRoute((route, { server }) => {
        if (route.url === '/fn') {
          server.mount(new Router('/late').get('/', () => 'ok'))
        }
      })
    })
    const status = async (path: string, user: string) =>
      (await app.request(path, { headers: { 'x-user': user } })).status

    for (const path of ['/fn', '/fn/nested', '/fn/mounted', '/fn/plugin', '/fn/late']) {
      calls = 0
      expect([path, await status(path, 'ana'), calls]).toEqual([path, 200, 1])
      expect([path, await status(path, 'bob'), calls]).toEqual([path, 403, 2])
    }

    await app.close()
  })

  it('still takes a class for a container key', async () => {
    class Unbound implements Guard {
      guard(): boolean {
        return true
      }
    }

    await expect(serve(new Router('/fn').guards([Unbound]).get('/', () => 'ok'))).rejects.toThrow(ErrGuardConfiguration)
  })

  it('names the function to an onRoute hook', async () => {
    const names: (string | undefined)[] = []
    function onlyMembers() {
      return true
    }
    const app = await serve(
      new Router('/fn').guards([onlyMembers, () => true]).get('/', () => 'ok'),
      a =>
        a.onRoute(route => {
          if (route.url === '/fn') {
            names.push(...(route.guards ?? []).map(guard => guard.name))
          }
        }),
    )

    expect(names).toEqual(['onlyMembers', 'anonymous'])

    await app.close()
  })
})

describe('use_guards_unbound', () => {
  it('rejects when the referenced guard has no binding', async () => {
    class UnboundGuard implements Guard {
      guard(): boolean {
        return true
      }
    }

    @UseGuards(UnboundGuard)
    @Controller('/unbound-guard')
    class UnboundGuardController {
      @Get('/')
      ok() {
        return { ok: true }
      }
    }
    void [UnboundGuardController]

    const app = buildApp()

    await expect(app.bootstrap()).rejects.toThrow(ErrGuardConfiguration)
  })
})
