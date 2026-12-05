import 'reflect-metadata'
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
import { createObserveModule } from '@nestjs/observe'
import { NestNodeApplication, NodeAdapter, NodeResponse } from '@nestjs/platform-node'
import { Observable } from 'rxjs'
import { z } from 'zod'

const PORT = parseInt(process.env.PORT ?? '3035', 10)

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
  @UseGuards(APIKeyGuard)
  @UseInterceptors(StandardSchemaSerializerInterceptor)
  @SerializeOptions({ schema: responseSchema })
  @HttpCode(200)
  test(
    @Param({ schema }) params: Schema,
    @Query({ schema }) query: Schema,
    @Body({ schema }) body: Schema,
    @Headers() headers: Record<string, string>,
    @Res({ passthrough: true }) res: NodeResponse,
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

// The single difference from the plain nestjs (node) request benchmark: the Observe agent at its defaults. It records a
// trace per request and a span per provider call (guard, interceptors, controller), encodes up to 1,000 request
// snapshots per flush interval on the main thread, and runs its event-loop delay and GC monitors. It has no credentials
// and keeps the hosted endpoint, so it sends nothing: no worker thread starts, and every flush drops the batch before
// serializing it. The credentials come out of the environment, and the endpoint is set here, so OBSERVE_* variables in
// the shell cannot turn sending on.
delete process.env.OBSERVE_APP_KEY
delete process.env.OBSERVE_APP_SECRET

const { ObserveModule, ObserveInstrument } = createObserveModule()

@Module({
  imports: [ObserveModule.forRoot({ serviceId: 'bench', endpoint: 'https://observe-api.nestjs.com' })],
  controllers: [TestController],
  providers: [RequestIDInterceptor],
})
class AppModule {}

const app = await NestFactory.create<NestNodeApplication>(AppModule, new NodeAdapter(), {
  logger: false,
  instrument: ObserveInstrument,
})
app.useGlobalPipes(new StandardSchemaValidationPipe())

await app.listen(PORT, '0.0.0.0')
