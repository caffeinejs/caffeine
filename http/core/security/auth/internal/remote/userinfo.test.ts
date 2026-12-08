import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fetchUserInfo } from './userinfo.js'

const ENDPOINT = 'https://provider.example.com/me'
const LEFT = new Error('client left')

describe('fetchUserInfo', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('cancels the body of an error answer, so its connection is freed', async () => {
    let cancelled = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), { status: 503 })),
    )

    await expect(
      fetchUserInfo(ENDPOINT, 'at', { timeout: 5 * Second, signal: new AbortController().signal }),
    ).rejects.toThrow('user info endpoint returned 503')
    expect(cancelled).toBe(true)
  })

  // A live call whose answer is not JSON is the provider's fault, and is reported as such.
  it('reports an answer that is not JSON while the client waits', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>maintenance</html>', { status: 200 })),
    )

    await expect(
      fetchUserInfo(ENDPOINT, 'at', { timeout: 5 * Second, signal: new AbortController().signal }),
    ).rejects.toThrow(/^user info response is not JSON: /)
  })

  it('stops reading the answer once the client has left', async () => {
    let reached!: () => void
    const requested = new Promise<void>(resolve => (reached = resolve))
    // A real body errors with the call's reason when the call is aborted: this one does too.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const signal = init!.signal!
        return new Response(
          new ReadableStream({
            start(controller) {
              signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
              reached()
            },
          }),
          { status: 200 },
        )
      }),
    )
    const request = new AbortController()

    const outcome = expect(
      fetchUserInfo(ENDPOINT, 'at', { timeout: 60 * Second, signal: request.signal }),
    ).rejects.toThrow(new Error('user info request failed: client left', { cause: LEFT }))
    await requested
    request.abort(LEFT)

    await outcome
  })

  it('ends the call at its timeout while the client waits', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<never>((_, reject) => {
            const signal = init!.signal!
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
      ),
    )

    const failure = await fetchUserInfo(ENDPOINT, 'at', {
      timeout: 50 * Millisecond,
      signal: new AbortController().signal,
    }).then(
      () => undefined,
      (e: unknown) => e as Error,
    )

    expect(failure).toBeInstanceOf(Error)
    const { cause, message } = failure as Error
    expect((cause as Error).name).toBe('TimeoutError')
    expect(message).toBe(`user info request failed: ${(cause as Error).message}`)
  })
})
