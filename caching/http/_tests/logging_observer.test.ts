import type { Bindings, LevelMapping, LogFn, Logger } from '@caffeinejs/application/logger'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { loggingCacheObserver, type CacheRoute } from '../index.js'

type Written = { severity: string; args: unknown[] }

/** A `Logger` that keeps what it was asked to write. */
class Recorder implements Logger {
  level = 'trace'
  readonly levels: LevelMapping = {
    values: { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 },
    labels: { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' },
  }

  readonly written: Written[] = []

  readonly trace = this.#record('trace')
  readonly debug = this.#record('debug')
  readonly info = this.#record('info')
  readonly warn = this.#record('warn')
  readonly error = this.#record('error')
  readonly fatal = this.#record('fatal')
  readonly silent = this.#record('silent')

  isLevelEnabled(): boolean {
    return true
  }

  bindings(): Bindings {
    return {}
  }

  child(): Logger {
    return this
  }

  flush(): void {
    // Nothing is buffered.
  }

  #record(severity: string): LogFn {
    return (...args: unknown[]): void => {
      this.written.push({ severity, args })
    }
  }
}

const route: CacheRoute = Object.freeze({ method: 'GET', url: '/pets/:id', handler: 'PetsController.find' })

describe('loggingCacheObserver', () => {
  it('writes at debug unless told otherwise', () => {
    const log = new Recorder()
    loggingCacheObserver(log).onBypass!({ route, reason: 'authorization' })
    loggingCacheObserver(log, { level: 'info' }).onBypass!({ route, reason: 'authorization' })

    expect(log.written.map(w => w.severity)).toEqual(['debug', 'info'])
  })

  it('writes the event as structured fields, with the message apart', () => {
    const log = new Recorder()
    loggingCacheObserver(log).onMiss!({ route, key: '%2Fpets%2F1', reason: 'absent' })

    const [fields, message] = log.written[0].args

    expect(message).toBe('cache miss')
    expect(fields).toMatchObject({ route, reason: 'absent' })
  })

  // A key carries the query string and every Vary header value — a bearer token when a route varies on
  // Authorization. A log is not where that belongs unless someone asked for it.
  it('leaves the cache key out of every record by default', () => {
    const log = new Recorder()
    const observer = loggingCacheObserver(log)

    observer.onHit!({ route, key: 'secret', revalidated: false, age: 1 * Second, coalesced: false, stale: false })
    observer.onMiss!({ route, key: 'secret', reason: 'absent' })
    observer.onStore!({ route, key: 'secret', size: 10, ttl: 60 * Second, tags: ['pets'] })
    observer.onSkip!({ route, key: 'secret', reason: 'entry-too-large', size: 10 })

    for (const { args } of log.written) {
      expect(args[0]).not.toHaveProperty('key')
    }
    expect(log.written[2].args[0]).toMatchObject({ tags: ['pets'] })
    expect(log.written[3].args).toEqual([{ route, reason: 'entry-too-large', bytes: 10 }, 'cache skip'])
  })

  it('writes the cache key when includeKeys is set', () => {
    const log = new Recorder()
    const observer = loggingCacheObserver(log, { includeKeys: true })

    observer.onHit!({ route, key: 'k1', revalidated: true, age: 1 * Second, coalesced: true, stale: false })
    observer.onSkip!({ route, key: 'k2', reason: 'set-cookie', size: 3 })
    observer.onMiss!({ route, key: 'k3', reason: 'absent' })
    observer.onStore!({ route, key: 'k4', size: 10, ttl: 60 * Second })

    expect(log.written[0].args[0]).toMatchObject({ key: 'k1', revalidated: true })
    expect(log.written[1].args[0]).toMatchObject({ key: 'k2', reason: 'set-cookie' })
    expect(log.written[2].args[0]).toMatchObject({ key: 'k3', reason: 'absent' })
    expect(log.written[3].args[0]).toMatchObject({ key: 'k4', bytes: 10 })
  })

  it('records an eviction by its tags', () => {
    const log = new Recorder()
    loggingCacheObserver(log).onInvalidate!({ route, tags: ['products', 'all'] })

    expect(log.written[0].args).toEqual([{ route, tags: ['products', 'all'] }, 'cache invalidate'])
  })

  // The age says how stale the answer that went out was, `replaced` what the handler had produced instead.
  it('records a stale entry served over a 5xx, with the key only when asked for', () => {
    const log = new Recorder()
    const event = { route, key: 'k', age: 90 * Second, replaced: 503 }

    loggingCacheObserver(log, { level: 'warn' }).onStaleIfError!(event)
    loggingCacheObserver(log, { includeKeys: true }).onStaleIfError!(event)

    expect(log.written).toEqual([
      { severity: 'warn', args: [{ route, ageSeconds: 90, replaced: 503 }, 'cache stale-if-error'] },
      { severity: 'debug', args: [{ route, ageSeconds: 90, replaced: 503, key: 'k' }, 'cache stale-if-error'] },
    ])
  })

  // An outage is not a debug-level outcome: it is written at error whatever `level` says.
  it('records a store failure at error, whatever the level', () => {
    const log = new Recorder()
    const error = new Error('store down')

    loggingCacheObserver(log, { level: 'trace' }).onError!({ route, operation: 'put', error })

    expect(log.written).toEqual([
      { severity: 'error', args: [{ route, operation: 'put', err: error }, 'cache store error'] },
    ])
  })

  // Whoever reads the log must not go looking at the store when it is the lock that is down.
  it('records a lock failure at error, told apart from a store failure', () => {
    const log = new Recorder()
    const error = new Error('lock down')
    const observer = loggingCacheObserver(log, { level: 'trace' })

    observer.onError!({ route, operation: 'lock', error })
    observer.onError!({ route, operation: 'get', error })

    const [lock, store] = log.written
    const fields = lock.args[0] as { operation: unknown; err: unknown }
    expect(lock.severity).toBe('error')
    expect(fields.operation).toBe('lock')
    expect(fields.err).toBe(error)
    expect(lock.args[1]).toEqual(expect.any(String))
    expect(store.args[1]).toEqual(expect.any(String))
    expect(lock.args[1]).not.toBe(store.args[1])
  })

  it('records the tags of an eviction that failed', () => {
    const log = new Recorder()
    const error = new Error('store down')

    loggingCacheObserver(log).onError!({ route, operation: 'evict', error, tags: ['pets', 'catalogue'] })

    const fields = log.written[0].args[0] as { tags: unknown; err: unknown }
    expect(fields.tags).toEqual(['pets', 'catalogue'])
    expect(fields.err).toBe(error)
  })
})
