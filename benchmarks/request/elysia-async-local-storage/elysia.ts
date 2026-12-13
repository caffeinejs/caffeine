import { AsyncLocalStorage } from 'node:async_hooks'

import { node } from '@elysiajs/node'
import { Elysia, t } from 'elysia'

const PORT = parseInt(process.env.PORT ?? '3039', 10)

const data = t.Object({ text: t.String(), num: t.Number(), bool: t.Boolean() })

// The single difference from the plain elysia request benchmark: the request id is also kept in AsyncLocalStorage
// and read back by the handler.
const requestContext = new AsyncLocalStorage<{ requestID: string }>()

new Elysia({ adapter: node(), aot: true })
  .wrap(
    fn =>
      (...args: unknown[]) =>
        requestContext.run({ requestID: '' }, () => fn(...args)),
  )
  .get('/health', () => ({ ok: true }))
  .onRequest(({ set }) => {
    const requestID = Math.random().toString(36).slice(2)
    const store = requestContext.getStore()
    if (store) {
      store.requestID = requestID
    }
    set.headers['x-request-id'] = requestID
  })
  .post(
    '/api/test/:text/:num/:bool',
    ({ params, query, body, request, set }) => {
      const hText = request.headers.get('text') ?? ''
      const hNum = request.headers.get('num') ?? ''
      const hBool = request.headers.get('bool') ?? ''

      // Written again from the context: a lost context fails the fixture test.
      set.headers['x-request-id'] = requestContext.getStore()?.requestID ?? ''
      set.headers['text'] = hText
      set.headers['num'] = hNum
      set.headers['bool'] = hBool

      return {
        params: { text: params.text, num: params.num, bool: params.bool },
        query: { text: query.text, num: query.num, bool: query.bool },
        body: { text: body.text, num: body.num, bool: body.bool },
      }
    },
    {
      beforeHandle({ request, set }) {
        if (request.headers.get('x-api-key') === 'benchmark') {
          return
        }
        set.status = 401
        return { error: 'Unauthorized' }
      },
      params: t.Object({ text: t.String(), num: t.Numeric(), bool: t.BooleanString() }),
      query: t.Object({ text: t.String(), num: t.Numeric(), bool: t.BooleanString() }),
      body: data,
    },
  )
  .listen({ port: PORT, hostname: '0.0.0.0' })
