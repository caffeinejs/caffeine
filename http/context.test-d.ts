import { Injectable } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import { createWebApplication } from './application.js'
import { IContext } from './context.js'

/** A request reads the options `onRoute` hooks wrote, frozen once they returned: a write is a type error, not a throw. */
declare const ctx: IContext

// @ts-expect-error -- a request reads a route's options and writes none
ctx.route!.options.cors = false
// @ts-expect-error -- a request reads its route; a route's own hooks are added in `onRoute` alone
ctx.route!.onRequest(() => undefined)
// @ts-expect-error -- the compiled authorization is read, never written
ctx.route!.authorization.authorizer = undefined
// @ts-expect-error -- a request reads its route's limits and writes none
ctx.route!.bodyLimit = 1

declare module './context.js' {
  interface ContextVariableMap {
    testDeclared: number
    testOptional?: string
  }
}

declare const varsCtx: IContext<{ tenant: string }>

// An augmented entry reaches every context, as declared, and a context's own variables add to it.
expectTypeOf(ctx.vars.testDeclared).toEqualTypeOf<number>()
expectTypeOf(ctx.vars.testOptional).toEqualTypeOf<string | undefined>()
expectTypeOf(ctx.vars.get('testDeclared')).toEqualTypeOf<number>()
expectTypeOf(varsCtx.vars.tenant).toEqualTypeOf<string>()
expectTypeOf(varsCtx.vars.get('tenant')).toEqualTypeOf<string>()
expectTypeOf(varsCtx.vars.get('testDeclared')).toEqualTypeOf<number>()
varsCtx.vars.set('tenant', 'acme')
varsCtx.vars.set('testDeclared', 1)

// A copy holds the entries alone.
// oxlint-disable-next-line typescript/no-misused-spread -- the copy losing its methods is what is tested
const copied = { ...varsCtx.vars }
expectTypeOf(copied.tenant).toEqualTypeOf<string>()
// @ts-expect-error -- `get` and `set` are inherited, so a copy has neither
copied.get('tenant')

// A context with variables goes to a helper that names none.
expectTypeOf(varsCtx).toExtend<IContext>()

// @ts-expect-error -- a key nothing declared is refused
void ctx.vars.testNope
// @ts-expect-error -- a key nothing declared is refused
ctx.vars.get('testNope')
// @ts-expect-error -- an entry takes its declared type
ctx.vars.set('testDeclared', 'x')
// @ts-expect-error -- an entry is written with `set`, never as a property
ctx.vars.testDeclared = 1

// An application's hook, which names no variables, writes an augmented entry.
createWebApplication().onRequest(hooked => hooked.vars.set('testDeclared', 1))

// A class injects the context with the token and types the parameter as the context.
@Injectable([IContext])
class _Reader {
  constructor(readonly ctx: IContext) {}
}
