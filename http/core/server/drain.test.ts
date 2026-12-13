import { describe, expect, it } from 'vitest'

import { ErrHTTPServiceUnavailable } from '../error/http.js'
import { Drain, type Drainable } from './drain.js'

const tick = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve))

function request(): Drainable & { readonly cuts: Error[] } {
  const cuts: Error[] = []
  return {
    cuts,
    cut(reason) {
      cuts.push(reason)
    },
  }
}

/** Watches `drained`: whether it has settled once the microtasks and the next tick are over. */
async function pending(drain: Drain): Promise<boolean> {
  let settled = false
  void drain.drained.then(() => (settled = true))
  await tick()
  return !settled
}

describe('Drain', () => {
  it('settles drained at once when closing with nothing in flight', async () => {
    const drain = new Drain()

    drain.close()
    expect(drain.closed).toBe(true)
    await drain.drained
  })

  it('waits for an admitted request until it is released', async () => {
    const drain = new Drain()
    const held = request()
    drain.admit(held)

    drain.close()

    expect(await pending(drain)).toBe(true)
    expect(drain.closed).toBe(false)

    drain.release(held)
    await drain.drained

    expect(drain.closed).toBe(true)
  })

  it('aborts its signal when closing starts, once', () => {
    const drain = new Drain()
    let aborts = 0
    drain.signal.addEventListener('abort', () => aborts++)

    expect(drain.signal.aborted).toBe(false)

    drain.close()
    drain.close()

    expect(drain.signal.aborted).toBe(true)
    expect(aborts).toBe(1)
  })

  it('holds drained for work until each hold is let go once, and refuses work once closed', async () => {
    const drain = new Drain()
    const first = drain.holdWork()!
    const second = drain.holdWork()!

    drain.close()
    first()
    first()

    expect(await pending(drain)).toBe(true)

    second()
    await drain.drained

    expect(drain.holdWork()).toBeUndefined()
  })

  it('ignores a request already released, or never admitted', async () => {
    const drain = new Drain()
    const a = request()
    const stranger = request()
    drain.admit(a)
    drain.release(a)
    drain.release(a)
    drain.release(stranger)

    drain.close()
    await drain.drained

    expect(a.cuts).toHaveLength(0)
    expect(stranger.cuts).toHaveLength(0)
    expect(drain.closed).toBe(true)
  })

  it('force cuts every request in flight and settles drained', async () => {
    const drain = new Drain()
    const a = request()
    const b = request()
    drain.admit(a)
    drain.admit(b)

    drain.force()
    await drain.drained

    expect(a.cuts).toHaveLength(1)
    expect(a.cuts[0]).toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(b.cuts).toHaveLength(1)
    expect(b.cuts[0]).toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(drain.closed).toBe(true)
    expect(drain.signal.aborted).toBe(true)
  })
})
