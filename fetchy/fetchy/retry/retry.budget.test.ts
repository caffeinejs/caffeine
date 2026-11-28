import { describe, expect, it } from 'vitest'

import { newClient } from '../client_builder.js'
import { API, GET, Param, Params } from '../decorators/index.js'
import { fakeJSONResponse, type TestTransport, TestTransportFactory } from '../transport.testkit.js'
import { ErrFetchyInvalidRetryOptions, Retry, RetryInterceptor } from './index.js'

@API('/users')
class UsersAPI {
  @GET('/{id}')
  @Retry({ backoff: 0, maxAttempts: 5 })
  @Params([Param('id')])
  get!: (id: string) => Promise<unknown>
}

function clientWith(interceptor: RetryInterceptor) {
  const factory = new TestTransportFactory()
  const api = newClient()
    .baseURL('http://example.test')
    .transportFactory(factory)
    .addInterceptor(interceptor)
    .build()
    .create(UsersAPI)
  return { api, transport: factory.transports[0] }
}

async function succeedingCall(api: UsersAPI, transport: TestTransport): Promise<void> {
  transport.willRespond(fakeJSONResponse(200, { id: '1' }))
  await api.get('1')
}

describe('RetryInterceptor budget', () => {
  // During an outage every caller retrying at full rate multiplies the load on a server trying to recover.
  it('stops retrying once more than half of its tokens are spent, and resumes as responses arrive', async () => {
    const { api, transport } = clientWith(new RetryInterceptor({ budget: { maxTokens: 4, tokenRatio: 0.5 } }))
    const sends = async (outcomes: number): Promise<number> => {
      const before = transport.sendCount
      for (let i = 0; i < outcomes; i++) {
        transport.willRespond(fakeJSONResponse(503, {}))
      }
      await expect(api.get('1')).rejects.toMatchObject({ status: 503 })
      return transport.sendCount - before
    }

    // Tokens 4 → 3 → 2: the second failure leaves no more than half.
    expect(await sends(2)).toBe(2)
    // 2 → 1.
    expect(await sends(1)).toBe(1)

    // Five responses give back 2.5 tokens: 1 → 3.5.
    for (let i = 0; i < 5; i++) {
      await succeedingCall(api, transport)
    }

    // 3.5 → 2.5 (retried) → 1.5 (refused).
    expect(await sends(2)).toBe(2)
  })

  it('is shared by every client the interceptor is added to', async () => {
    const interceptor = new RetryInterceptor({ budget: { maxTokens: 4, tokenRatio: 0.5 } })
    const first = clientWith(interceptor)
    const second = clientWith(interceptor)

    first.transport.willRespond(fakeJSONResponse(503, {})).willRespond(fakeJSONResponse(503, {}))
    await expect(first.api.get('1')).rejects.toMatchObject({ status: 503 })
    expect(first.transport.sendCount).toBe(2)

    second.transport.willRespond(fakeJSONResponse(503, {}))
    await expect(second.api.get('1')).rejects.toMatchObject({ status: 503 })
    expect(second.transport.sendCount).toBe(1)
  })

  it('does not limit RetryInterceptor.INSTANCE, which has no budget', async () => {
    const { api, transport } = clientWith(RetryInterceptor.INSTANCE)

    for (let call = 0; call < 3; call++) {
      for (let i = 0; i < 5; i++) {
        transport.willRespond(fakeJSONResponse(503, {}))
      }
      await expect(api.get('1')).rejects.toMatchObject({ status: 503 })
    }

    expect(transport.sendCount).toBe(15)
  })

  it.each([
    [
      'Cannot apply RetryInterceptor: budget.maxTokens must be a finite number greater than 0, got "0"',
      { maxTokens: 0 },
    ],
    [
      'Cannot apply RetryInterceptor: budget.tokenRatio must be a finite number greater than 0, got "NaN"',
      { tokenRatio: Number.NaN },
    ],
  ])('refuses a budget that is not a finite number greater than 0: %s', (firstLine, budget) => {
    let error: unknown

    try {
      new RetryInterceptor({ budget })
    } catch (thrown) {
      error = thrown
    }

    expect(error).toBeInstanceOf(ErrFetchyInvalidRetryOptions)
    expect((error as Error).message.split('\n')[0]).toBe(firstLine)
  })
})
