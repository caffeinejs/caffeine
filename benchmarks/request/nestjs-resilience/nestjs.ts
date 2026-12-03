import 'reflect-metadata'
import { Second } from '@caffeinejs/std/duration'
import {
  Body,
  CallHandler,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Headers,
  HttpCode,
  Injectable,
  Module,
  NestInterceptor,
  Param,
  Post,
  Query,
  Res,
  SerializeOptions,
  StandardSchemaSerializerInterceptor,
  StandardSchemaValidationPipe,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify'
import { Bulkhead, CircuitBreaker, ResilienceModule, Retry, Timeout } from '@nestjs/resilience'
import { FastifyReply } from 'fastify'
import { Observable } from 'rxjs'
import { z } from 'zod'

const PORT = parseInt(process.env.PORT ?? '3022', 10)

const schema = z.object({
  text: z.string(),
  num: z.coerce.number().int(),
  bool: z.preprocess(v => v === 'true' || v === true, z.boolean()),
})
type Schema = z.infer<typeof schema>

const responseSchema = z.object({
  params: schema,
  query: schema,
  body: schema,
})

@Injectable()
class RequestIDInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse<{ header: (name: string, value: string) => void }>()
    res.header('x-request-id', Math.random().toString(36).slice(2))
    return next.handle()
  }
}

@Injectable()
class APIKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string> }>()
    if (req.headers['x-api-key'] !== 'benchmark') {
      throw new UnauthorizedException()
    }
    return true
  }
}

@Controller()
@UseInterceptors(RequestIDInterceptor)
class TestController {
  @Get('/health')
  health() {
    return { ok: true }
  }

  @Post('/api/test/:text/:num/:bool')
  // Idempotent: a retry on a POST handler that does not declare it is skipped.
  @Retry({ idempotent: true })
  @CircuitBreaker()
  @Timeout(10 * Second)
  @Bulkhead({ maxConcurrent: 10_000 })
  @UseGuards(APIKeyGuard)
  @UseInterceptors(StandardSchemaSerializerInterceptor)
  @SerializeOptions({ schema: responseSchema })
  @HttpCode(200)
  test(
    @Param({ schema }) params: Schema,
    @Query({ schema }) query: Schema,
    @Body({ schema }) body: Schema,
    @Headers() headers: Record<string, string>,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    res.header('text', headers.text)
    res.header('num', headers.num)
    res.header('bool', headers.bool)

    return {
      params: { text: params.text, num: params.num, bool: params.bool },
      query: { text: query.text, num: query.num, bool: query.bool },
      body: { text: body.text, num: body.num, bool: body.bool },
    }
  }
}

// The single difference from the plain nestjs request benchmark: retry, circuit breaker, timeout and bulkhead around the
// handler. No stage ever acts: the handler never fails, the timeout is far above any response time, and the bulkhead
// is wider than the load window. The run measures the overhead of the stages in the request path.
@Module({
  imports: [ResilienceModule.forRoot()],
  controllers: [TestController],
  providers: [RequestIDInterceptor],
})
class AppModule {}

const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { logger: false })
app.useGlobalPipes(new StandardSchemaValidationPipe())

await app.listen(PORT, '0.0.0.0')
