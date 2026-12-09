import type { StoredCookieSession } from '@caffeinejs/http'
import { Hour, Minute } from '@caffeinejs/std/duration'
import { describe, it, expect } from 'vitest'

import { TestCookieSessionStore } from './cookie_session_store.js'

/**
 * The store expires sessions against a monotonic clock, which fake timers do not reach.
 * Driving time by hand is also more honest: the assertions say exactly how far the clock
 * moved, with no dependency on which globals the timer library happens to patch.
 */
function manualClock() {
  let ms = 0
  return { now: () => ms, advance: (by: number) => void (ms += by) }
}

function session(subject: string, issuingScheme = 'Google', loginSubject?: string): StoredCookieSession {
  return {
    subject,
    session: {
      authenticated: true,
      identities: [
        {
          authenticationType: issuingScheme,
          authenticated: true,
          roleClaimType: 'roles',
          claims: [{ type: 'sub', value: subject, issuer: 'https://example.com' }],
        },
      ],
      issuingScheme,
      ...(loginSubject === undefined ? {} : { loginSubject }),
    },
  }
}

describe('TestCookieSessionStore', () => {
  it('round-trips a stored session', async () => {
    const store = new TestCookieSessionStore()
    await store.store('k1', session('u1'), 1 * Hour)

    expect(await store.retrieve('k1')).toEqual(session('u1'))
  })

  it('returns undefined for an unknown key', async () => {
    const store = new TestCookieSessionStore()
    expect(await store.retrieve('nope')).toBeUndefined()
  })

  it('returns undefined after remove', async () => {
    const store = new TestCookieSessionStore()
    await store.store('k1', session('u1'), 1 * Hour)
    await store.remove('k1')

    expect(await store.retrieve('k1')).toBeUndefined()
  })

  it('removing an unknown key is a no-op', async () => {
    const store = new TestCookieSessionStore()
    await expect(store.remove('nope')).resolves.toBeUndefined()
  })

  it('clear() forgets everything', async () => {
    const store = new TestCookieSessionStore()
    await store.store('a', session('u1'), 1 * Hour)
    await store.store('b', session('u2'), 1 * Hour)

    store.clear()

    expect(store.size).toBe(0)
    expect(await store.retrieve('a')).toBeUndefined()
  })
})

describe('TestCookieSessionStore expiry', () => {
  it('stops returning a session once its ttl has passed', async () => {
    const clock = manualClock()
    const store = new TestCookieSessionStore({ clock })
    await store.store('k1', session('u1'), 1 * Minute)

    clock.advance(59_000)
    expect(await store.retrieve('k1')).toEqual(session('u1'))

    clock.advance(2_000)
    expect(await store.retrieve('k1')).toBeUndefined()
  })

  it('drops expired sessions from the count', async () => {
    const clock = manualClock()
    const store = new TestCookieSessionStore({ clock })
    await store.store('a', session('u1'), 1 * Minute)
    await store.store('b', session('u2'), 10 * Minute)

    clock.advance(61_000)

    expect(store.size).toBe(1)
  })

  it('does not accumulate expired sessions', async () => {
    const clock = manualClock()
    const store = new TestCookieSessionStore({ clock })

    for (let i = 0; i < 50; i++) {
      await store.store(`k${i}`, session(`u${i}`), 1 * Minute)
      clock.advance(61_000)
    }

    expect(store.size).toBe(0)
  })
})

describe('TestCookieSessionStore.removeBySubject()', () => {
  // The reason a session store exists at all: revoking every session a user holds, which a
  // self-contained session cookie can never do.
  it('revokes every session belonging to the subject', async () => {
    const store = new TestCookieSessionStore()
    await store.store('a', session('u1'), 1 * Hour)
    await store.store('b', session('u1'), 1 * Hour)
    await store.store('c', session('u1'), 1 * Hour)

    await store.removeBySubject('u1')

    expect(await store.retrieve('a')).toBeUndefined()
    expect(await store.retrieve('b')).toBeUndefined()
    expect(await store.retrieve('c')).toBeUndefined()
  })

  it('leaves other subjects untouched', async () => {
    const store = new TestCookieSessionStore()
    await store.store('a', session('u1'), 1 * Hour)
    await store.store('b', session('u2'), 1 * Hour)

    await store.removeBySubject('u1')

    expect(await store.retrieve('a')).toBeUndefined()
    expect(await store.retrieve('b')).toEqual(session('u2'))
  })

  it('is a no-op for an unknown subject', async () => {
    const store = new TestCookieSessionStore()
    await store.store('a', session('u1'), 1 * Hour)

    await expect(store.removeBySubject('nobody')).resolves.toBeUndefined()
    expect(await store.retrieve('a')).toEqual(session('u1'))
  })

  // Two identity providers may each have a user with the same subject.
  it('revokes only the sessions the issuing scheme signed in, when one is given', async () => {
    const store = new TestCookieSessionStore()
    await store.store('google', session('123', 'Google'), 1 * Hour)
    await store.store('github', session('123', 'GitHub'), 1 * Hour)
    await store.store('other-subject', session('456', 'GitHub'), 1 * Hour)

    await store.removeBySubject('123', 'GitHub')

    expect(await store.retrieve('github')).toBeUndefined()
    expect(await store.retrieve('google')).toEqual(session('123', 'Google'))
    expect(await store.retrieve('other-subject')).toEqual(session('456', 'GitHub'))
  })

  // A provider's user linked to an application user signs in under the application's id. Revoked by what the provider
  // calls the user, every session the provider signed in goes, whatever id it carries.
  it('matches the subject the issuing scheme knows the user by, when one is given', async () => {
    const store = new TestCookieSessionStore()
    await store.store('linked', session('app-7', 'Google', 'g-1'), 1 * Hour)
    await store.store('unlinked', session('g-1', 'Google', 'g-1'), 1 * Hour)
    await store.store('other-scheme', session('g-1', 'GitHub'), 1 * Hour)

    await store.removeBySubject('g-1', 'Google')

    expect(await store.retrieve('linked')).toBeUndefined()
    expect(await store.retrieve('unlinked')).toBeUndefined()
    expect(await store.retrieve('other-scheme')).toEqual(session('g-1', 'GitHub'))
  })

  it("matches the principal's sub when no issuing scheme is given", async () => {
    const store = new TestCookieSessionStore()
    await store.store('linked', session('app-7', 'Google', 'g-1'), 1 * Hour)
    await store.store('unlinked', session('g-1', 'Google', 'g-1'), 1 * Hour)

    await store.removeBySubject('app-7')

    expect(await store.retrieve('linked')).toBeUndefined()
    expect(await store.retrieve('unlinked')).toEqual(session('g-1', 'Google', 'g-1'))
  })

  // The application's id is not a subject the provider knows.
  it("does not match the application's id against the issuing scheme's subject", async () => {
    const store = new TestCookieSessionStore()
    await store.store('linked', session('app-7', 'Google', 'g-1'), 1 * Hour)

    await store.removeBySubject('app-7', 'Google')

    expect(await store.retrieve('linked')).toEqual(session('app-7', 'Google', 'g-1'))
  })
})
