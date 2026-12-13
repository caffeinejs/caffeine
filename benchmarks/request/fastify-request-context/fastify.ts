import { fastifyRequestContext } from '@fastify/request-context'
import Fastify from 'fastify'

declare module '@fastify/request-context' {
  interface RequestContextData {
    requestID: string
  }
}

const PORT = parseInt(process.env.PORT ?? '3036', 10)
const app = Fastify({ logger: false })

const schema = {
  type: 'object',
  required: ['text', 'num', 'bool'],
  properties: {
    text: { type: 'string' },
    num: { type: 'number' },
    bool: { type: 'boolean' },
  },
}

// The single difference from the plain fastify request benchmark: the request id is also kept in AsyncLocalStorage
// and read back by the handler. Awaited so the plugin opens the context before the hook below writes to it.
await app.register(fastifyRequestContext)

app.addHook('onRequest', (req, reply, done) => {
  const requestID = Math.random().toString(36).slice(2)
  req.requestContext.set('requestID', requestID)
  reply.header('x-request-id', requestID)
  done()
})

app.get('/health', () => ({ ok: true }))

app.post<{
  Params: { text: string; num: number; bool: boolean }
  Querystring: { text: string; num: number; bool: boolean }
  Body: { text: string; num: number; bool: boolean }
}>(
  '/api/test/:text/:num/:bool',
  {
    preHandler: (req, reply, done) => {
      if (req.headers['x-api-key'] !== 'benchmark') {
        reply.code(401).send({ error: 'Unauthorized' })
        return
      }
      done()
    },
    schema: {
      params: schema,
      querystring: schema,
      body: schema,
    },
  },
  (req, reply) => {
    const p = req.params
    const q = req.query
    const h = req.headers
    const b = req.body

    // Written again from the context: a lost context blanks the header, which the fixture test rejects.
    reply.header('x-request-id', req.requestContext.get('requestID'))
    reply.header('text', h.text)
    reply.header('num', h.num)
    reply.header('bool', h.bool)

    reply.send({
      params: { text: p.text, num: p.num, bool: p.bool },
      query: { text: q.text, num: q.num, bool: q.bool },
      body: { text: b.text, num: b.num, bool: b.bool },
    })
  },
)

await app.ready()
await app.listen({ port: PORT, host: '0.0.0.0' })
