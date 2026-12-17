import { Second } from '@caffeinejs/std/duration'
import { WaitingError } from 'bullmq'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeWorker } from '../bullmq.testkit.js'
import type { JobProcessor } from '../config.js'
import { job, queue } from '../contract.js'
import { RecordingLogger } from '../log.testkit.js'
import type { ClassWork, FileWork, FunctionWork } from './plan.js'
import { WorkerHost } from './worker_host.js'

const Emails = queue('emails', { welcome: job() })
const DRAIN = 20 * Second

function setup(work: ClassWork | FunctionWork | FileWork, closeGate?: Promise<void>) {
  const log = new RecordingLogger()
  let worker!: FakeWorker
  const host = new WorkerHost({
    plan: { queue: Emails, owner: 'EmailProcessor', settings: {}, notRetryable: [], work },
    create: processor => (worker = new FakeWorker('emails', processor as JobProcessor, {}, closeGate)) as never,
    around: [],
    notRetryable: [],
    drainTimeout: DRAIN,
    log,
  })

  return { host, worker, log }
}

function functions(handler: JobProcessor): FunctionWork {
  return { kind: 'functions', handlers: new Map([['welcome', handler]]) }
}

/** Rejects when its job is aborted, as a handler that honours its signal does. */
const abortable: JobProcessor = (_job, _token, signal) =>
  new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))))

/** Whether `promise` has settled by now. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(() => (settled = true))
  await vi.advanceTimersByTimeAsync(0)
  return settled
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('WorkerHost', () => {
  it('takes in jobs only once started', () => {
    const { host, worker } = setup(functions(async () => undefined))

    expect(host.worker).toBe(worker)
    expect([host.started, worker.isRunning()]).toEqual([false, false])

    host.start()
    expect([host.started, worker.isRunning()]).toEqual([true, true])
  })

  it('logs a worker that fails to run, which nothing awaits', async () => {
    const { host, worker, log } = setup(functions(async () => undefined))
    const failure = new Error('already running')
    worker.run = () => Promise.reject(failure)

    host.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(failure)
  })

  it('waits for the running jobs and cancels none when they end in time', async () => {
    const gate = deferred()
    const { host, worker, log } = setup(functions(() => gate.promise))
    host.start()
    const running = worker.deliver({ name: 'welcome' })

    const stopped = host.stop()
    await vi.advanceTimersByTimeAsync(DRAIN - 1)
    expect(await isSettled(stopped)).toBe(false)

    gate.resolve()
    await Promise.all([running, stopped])
    expect(worker.cancelled).toEqual([])
    expect(log.records).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts the running jobs at the drain timeout, not before, and puts them back in the queue', async () => {
    const moveToWait = vi.fn(async () => 0)
    const { host, worker } = setup(functions(abortable))
    host.start()
    const running = worker.deliver({ name: 'welcome', moveToWait })
    const outcome = expect(running).rejects.toBeInstanceOf(WaitingError)

    const stopped = host.stop()
    await vi.advanceTimersByTimeAsync(DRAIN - 1)
    expect(worker.cancelled).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(worker.cancelled).toHaveLength(1)
    await outcome
    expect(moveToWait).toHaveBeenCalledExactlyOnceWith('token')
    await stopped
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts the running jobs 2 seconds before the application has no time left, not before', async () => {
    const { host, worker } = setup(functions(abortable))
    host.start()
    void worker.deliver({ name: 'welcome', moveToWait: async () => 0 }).catch(() => undefined)

    const stopped = host.stop(10 * Second)
    await vi.advanceTimersByTimeAsync(8 * Second - 1)
    expect(worker.cancelled).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(worker.cancelled).toHaveLength(1)
    await stopped
  })

  it('aborts the running jobs at once, and puts them back, when the application has no time left', async () => {
    const moveToWait = vi.fn(async () => 0)
    const { host, worker } = setup(functions(abortable))
    host.start()
    const running = worker.deliver({ name: 'welcome', moveToWait })
    const outcome = expect(running).rejects.toBeInstanceOf(WaitingError)

    const stopped = host.stop(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.cancelled).toHaveLength(1)

    await outcome
    expect(moveToWait).toHaveBeenCalledExactlyOnceWith('token')
    await stopped
  })

  it('gives up on a handler that ignores its signal, so the application can close', async () => {
    const { host, worker, log } = setup(functions(() => new Promise(() => undefined)))
    host.start()
    void worker.deliver({ name: 'welcome' })

    const stopped = host.stop()
    await vi.advanceTimersByTimeAsync(DRAIN + 2 * Second - 1)
    expect(await isSettled(stopped)).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await stopped
    expect(log.at('warn')).toHaveLength(2)
  })

  it('never aborts a sandboxed job, which would fail for good', async () => {
    const { host, worker, log } = setup({ kind: 'file', file: '/media.cjs' }, new Promise(() => undefined))
    expect(worker.processor).toBe('/media.cjs')
    host.start()

    const stopped = host.stop()
    await vi.advanceTimersByTimeAsync(DRAIN - 1)
    expect(await isSettled(stopped)).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await stopped
    expect(worker.cancelled).toEqual([])
    expect(log.at('warn')).toHaveLength(1)
  })

  it('closes once, however often it is stopped', async () => {
    const { host, worker } = setup(functions(async () => undefined))
    host.start()

    await Promise.all([host.stop(), host.stop()])
    await host.stop()

    expect(worker.closes).toBe(1)
  })

  it('waits for an event method that is still running, which may use what the container closes next', async () => {
    const gate = deferred()
    const { host, worker } = setup({
      kind: 'class',
      target: {
        type: Object,
        provider: { get: () => ({ welcome: () => undefined, onCompleted: () => gate.promise }) },
      },
      handlers: new Map([['welcome', 'welcome']]),
      errors: new Map(),
      events: new Map([['onCompleted', 'completed']]),
    })
    host.start()
    worker.emit('completed')

    const stopped = host.stop()
    expect(await isSettled(stopped)).toBe(false)
    expect(worker.closed).toBe(true)

    gate.resolve()
    await stopped
  })

  it('logs a close that fails, and still waits for an event method that is running', async () => {
    const gate = deferred()
    const { host, worker, log } = setup({
      kind: 'class',
      target: {
        type: Object,
        provider: { get: () => ({ welcome: () => undefined, onCompleted: () => gate.promise }) },
      },
      handlers: new Map([['welcome', 'welcome']]),
      errors: new Map(),
      events: new Map([['onCompleted', 'completed']]),
    })
    const failure = new Error('connection lost')
    worker.close = () => Promise.reject(failure)
    host.start()
    worker.emit('completed')

    const stopped = host.stop()
    expect(await isSettled(stopped)).toBe(false)

    gate.resolve()
    await stopped

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(failure)
  })
})
