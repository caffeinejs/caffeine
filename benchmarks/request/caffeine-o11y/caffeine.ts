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
import { O11y } from '@caffeinejs/o11y'
import { Counted, Traced } from '@caffeinejs/o11y/aop'
import { o11y } from '@caffeinejs/o11y/http'
import { Hour } from '@caffeinejs/std/duration'
import { context } from '@opentelemetry/api'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { TracerProvider } from '@opentelemetry/sdk-trace'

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

  @Traced()
  @Counted({ name: 'bench.requests' })
  @Post('/api/test/:text/:num/:bool')
  @UseGuards(APIKeyGuard)
  @Args([$p.context(), $p.param(), $p.query(), $p.body(), $p.header()])
  @Schema({ params: schema, querystring: schema, body: schema, response: responseSchema })
  helloWorld(ctx: IContext, params: DataSchema, query: DataSchema, body: DataSchema, header: Record<string, string>) {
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

// The single difference from the plain caffeine request benchmark: the o11y setup. A server span and a duration
// measurement per request from o11y(), and a span and a count per call from @Traced and @Counted. The providers are
// the SDK's, so every span and measurement is recorded, and they export nothing, so the run measures the
// instrumentation, not an exporter. A meter provider aggregates only for a reader, so it gets one that never exports
// within a run. The context manager is registered because o11y() refuses to trace without it.
const app = createWebApplication({ adapter: node() })
  .install(
    O11y(o => {
      context.setGlobalContextManager(o.contextManager)
      o.tracerProvider(new TracerProvider()).meterProvider(
        new MeterProvider({
          readers: [
            new PeriodicExportingMetricReader({
              exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
              exportIntervalMillis: 1 * Hour,
            }),
          ],
        }),
      )
    }),
  )
  .use(o11y())

app.use((ctx, next) => {
  ctx.header('x-request-id', Math.random().toString(36).slice(2))
  return next()
})

await app.run({ port: PORT, host: '0.0.0.0' })
