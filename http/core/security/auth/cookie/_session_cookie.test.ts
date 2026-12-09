import { describe, it, expect, vi, afterEach } from 'vitest'

import { nowSeconds } from '../internal/series_token.js'
import { openSessionRef, sealSession, sealSessionRef, unsealSession } from './_session_cookie.js'

const SECRET = 'session-secret-that-is-at-least-32-bytes!'

afterEach(() => {
  vi.useRealTimers()
})

describe('session cookie sealing', () => {
  it('round-trips a payload', async () => {
    const sealed = await sealSession({ scheme: 'Cookie', sub: 'u1' }, SECRET, 'Cookie', nowSeconds() + 3600)
    const payload = await unsealSession<{ scheme: string; sub: string }>(sealed, SECRET, 'Cookie')
    expect(payload.scheme).toBe('Cookie')
    expect(payload.sub).toBe('u1')
  })

  it('rejects a tampered cookie', async () => {
    const sealed = await sealSession({ sub: 'u1' }, SECRET, 'Cookie', nowSeconds() + 3600)
    const tampered = `${sealed.slice(0, -3)}xyz`
    await expect(unsealSession(tampered, SECRET, 'Cookie')).rejects.toThrow()
  })

  it('rejects a cookie sealed under a different secret', async () => {
    const sealed = await sealSession({ sub: 'u1' }, SECRET, 'Cookie', nowSeconds() + 3600)
    await expect(unsealSession(sealed, 'a-completely-different-secret-32bytes!!', 'Cookie')).rejects.toThrow()
  })

  it('rejects a cookie sealed under a different scheme name', async () => {
    const sealed = await sealSession({ sub: 'u1' }, SECRET, 'Cookie', nowSeconds() + 3600)
    await expect(unsealSession(sealed, SECRET, 'OtherCookie')).rejects.toThrow()
  })

  it('rejects an expired cookie', async () => {
    vi.useFakeTimers()
    const sealed = await sealSession({ sub: 'u1' }, SECRET, 'Cookie', nowSeconds() + 60)
    vi.setSystemTime(Date.now() + 120_000)
    await expect(unsealSession(sealed, SECRET, 'Cookie')).rejects.toThrow()
  })
})

describe('session reference cookie sealing', () => {
  it('opens a reference it sealed, with its key and expiry', async () => {
    const exp = nowSeconds() + 3600
    const sealed = await sealSessionRef('stored-session-key', SECRET, 'Cookie', exp)

    expect(await openSessionRef(sealed, SECRET, 'Cookie')).toEqual({ key: 'stored-session-key', exp, renew: false })
  })

  it('opens a reference an older secret sealed, and says it is to be sealed again', async () => {
    const exp = nowSeconds() + 3600
    const sealed = await sealSessionRef('stored-session-key', SECRET, 'Cookie', exp)

    const opened = await openSessionRef(sealed, ['a-newer-session-secret-of-32-characters-or-more', SECRET], 'Cookie')

    expect(opened).toEqual({ key: 'stored-session-key', exp, renew: true })
  })

  // An inline session is a complete credential: taking one for a reference would route around the store.
  it('refuses a session token as a reference, and a reference as a session token', async () => {
    const exp = nowSeconds() + 3600
    const session = await sealSession({ key: 'stored-session-key' }, SECRET, 'Cookie', exp)
    const reference = await sealSessionRef('stored-session-key', SECRET, 'Cookie', exp)

    await expect(openSessionRef(session, SECRET, 'Cookie')).rejects.toThrow()
    await expect(unsealSession(reference, SECRET, 'Cookie')).rejects.toThrow()
  })

  it('refuses a reference sealed under a different scheme name', async () => {
    const sealed = await sealSessionRef('stored-session-key', SECRET, 'Cookie', nowSeconds() + 3600)

    await expect(openSessionRef(sealed, SECRET, 'OtherCookie')).rejects.toThrow()
  })

  it('refuses a reference without a key', async () => {
    const sealed = await sealSessionRef('', SECRET, 'Cookie', nowSeconds() + 3600)

    await expect(openSessionRef(sealed, SECRET, 'Cookie')).rejects.toBeInstanceOf(TypeError)
  })
})
