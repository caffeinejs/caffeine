import { Controller, Get, Args, $p, type IContext, type ActionResult } from '../index.js'

/**
 * A picker whose function annotates the request it reads is accepted among a route's pickers; `npm run test:typecheck`
 * is the test.
 */

interface WithContext {
  httpContext: IContext
}

@Controller('/callers')
class CallersController {
  // The reported case.
  @Get('/annotated')
  @Args([$p.pick((req: WithContext) => req.httpContext.user)])
  annotated(_user: unknown): ActionResult {
    return null
  }

  // An annotated pick sits alongside the built-ins in the same list.
  @Get('/mixed')
  @Args([$p.pick((req: WithContext) => req.httpContext.user), $p.param('id'), $p.body()])
  mixed(_user: unknown, _id: unknown, _body: unknown): ActionResult {
    return null
  }

  // The unannotated form, which always worked.
  @Get('/inferred')
  @Args([$p.pick(req => (req as WithContext).httpContext.user)])
  inferred(_user: unknown): ActionResult {
    return null
  }

  // A built-in wrapped in `map` — its declared request type must stay assignable too.
  @Get('/mapped')
  @Args([$p.map($p.context(), (ctx: IContext) => ctx.user)])
  mapped(_user: unknown): ActionResult {
    return null
  }

  @Get('/user')
  @Args([$p.user()])
  user(_user: unknown): ActionResult {
    return null
  }
}

void CallersController
