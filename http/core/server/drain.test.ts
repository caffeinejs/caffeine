import { describe, expect, it } from 'vitest'

import { ErrHTTPServiceUnavailable } from '../error/http.js'
import { Drain, type Drainable } from './drain.js'

const tick = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve))

function request(onCut?: () => void): Drainable & { readonly cuts: Error[] } {
  const cuts: Error[] = []
  return {
    cuts,
    cut(reason) {
      cuts.push(reason)
      onCut?.()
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

  it('cuts an unread body once only answered requests are left', async () => {
    const drain = new Drain()
    const a = request()
    const b = request()
    drain.admit(a)
    drain.admit(b)
    drain.answered(a)
    drain.unread(a)

    drain.close()

    expect(a.cuts).toHaveLength(0)

    drain.answered(b)

    expect(a.cuts).toHaveLength(1)
    expect(a.cuts[0]).toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(await pending(drain)).toBe(true)

    drain.release(a)
    drain.release(b)
    await drain.drained
  })

  it('cuts each unread body once across successive sweeps while work holds the drain', () => {
    const drain = new Drain()
    const hold = drain.holdWork()!
    const a = request()
    drain.admit(a)
    drain.answered(a)
    drain.unread(a)

    drain.close()

    expect(a.cuts).toHaveLength(1)

    const c = request()
    drain.admit(c)
    drain.answered(c)
    drain.unread(c)

    expect(c.cuts).toHaveLength(1)
    expect(a.cuts).toHaveLength(1)

    hold()
  })

  it('never cuts an answered request until it is marked unread', async () => {
    const drain = new Drain()
    const a = request()
    drain.admit(a)
    drain.answered(a)

    drain.close()

    expect(a.cuts).toHaveLength(0)
    expect(await pending(drain)).toBe(true)

    drain.unread(a)

    expect(a.cuts).toHaveLength(1)
  })

  it('cuts in the same sweep a body marked unread by another cut', () => {
    const drain = new Drain()
    const b = request()
    drain.admit(b)
    drain.answered(b)
    const a = request(() => drain.unread(b))
    drain.admit(a)
    drain.answered(a)
    drain.unread(a)

    drain.close()

    expect(a.cuts).toHaveLength(1)
    expect(b.cuts).toHaveLength(1)
  })

  it('ignores a request already released, or never admitted', async () => {
    const drain = new Drain()
    const a = request()
    const stranger = request()
    drain.admit(a)
    drain.answered(a)
    drain.release(a)
    drain.release(a)
    drain.unread(a)
    drain.unread(stranger)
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
