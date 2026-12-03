import { $t } from '@caffeinejs/application/schema'
import { Injectable } from '@caffeinejs/di'
import {
  Controller,
  Get,
  Args,
  Post,
  Schema,
  $p,
  GuardResult,
  UseGuards,
  type Guard,
  type GuardInput,
  type IContext,
  createWebApplication,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Bulkhead, CircuitBreaker, Resilience, Retry, TimeLimiter } from '@caffeinejs/resilience/aop'
import { ResilienceHTTP } from '@caffeinejs/resilience/http'
import { Second } from '@caffeinejs/std/duration'

const PORT = parseInt(process.env.PORT ?? '3000', 10)

interface DataSchema {
  text: string
  num: number
  bool: boolean
}

const schema = $t.Object({
  text: $t.String(),
  num: $t.Number(),
  bool: $t.Boolean(),
})

const responseSchema = {
  200: $t.Object({
    params: schema,
    query: schema,
    body: schema,
  }),
}

@Injectable()
class APIKeyGuard implements Guard {
  guard(input: GuardInput): boolean | GuardResult {
    if (input.context.req.header('x-api-key') !== 'benchmark') {
      return GuardResult.unauthenticated('Invalid API key')
    }
    return true
  }
}

@Controller('')
class AppController {
  @Get('/health')
  health() {
    return { ok: true }
  }

  // Repeatable: ResilienceHTTP refuses a retry on a POST handler that does not declare running it twice safe.
  @Retry('bench', { repeatable: true })
  @CircuitBreaker('bench')
  @TimeLimiter('bench')
  @Bulkhead('bench')
  @Post('/api/test/:text/:num/:bool')
  @UseGuards(APIKeyGuard)
  @Args([$p.context(), $p.param(), $p.query(), $p.body(), $p.header()])
  @Schema({ params: schema, querystring: schema, body: schema, response: responseSchema })
  async helloWorld(
    ctx: IContext,
    params: DataSchema,
    query: DataSchema,
    body: DataSchema,
    header: Record<string, string>,
  ): Promise<{ params: DataSchema; query: DataSchema; body: DataSchema }> {
    ctx.header('text', header.text)
    ctx.header('num', header.num)
    ctx.header('bool', header.bool)

    return {
      params: { text: params.text, num: params.num, bool: params.bool },
      query: { text: query.text, num: query.num, bool: query.bool },
      body: { text: body.text, num: body.num, bool: body.bool },
    }
  }
}

void [AppController]

// The single difference from the plain caffeine request benchmark: retry, circuit breaker, time limiter and bulkhead
// around the handler, which is async because they wrap only a method that returns a promise. No stage ever acts: the
// handler never fails, the timeout is far above any response time, and the bulkhead is wider than the load window.
// The run measures the overhead of the stages in the request path.
const app = createWebApplication({ adapter: node() })
  .install(
    Resilience(r =>
      r.preset('bench', p =>
        p
          .retry()
          .circuitBreaker()
          .timeLimiter({ timeoutDuration: 10 * Second })
          .bulkhead({ maxConcurrentCalls: 10_000, maxQueuedCalls: 0 }),
      ),
    ),
  )
  .install(ResilienceHTTP())

app.use((ctx, next) => {
  ctx.header('x-request-id', Math.random().toString(36).slice(2))
  return next()
})

await app.run({ port: PORT, host: '0.0.0.0' })
