import { describe, expect, it } from 'vitest'

import { deferred, FakeWorker } from '../bullmq.testkit.js'
import { RecordingLogger } from '../log.testkit.js'
import { settledWithin, subscribe } from './events.js'
import type { Instance } from './instance.js'

function setup(method: (...args: any[]) => unknown) {
  const worker = new FakeWorker('emails', async () => undefined, {})
  const log = new RecordingLogger()
  const instance: Instance = { onCompleted: method }
  const subscription = subscribe(
    worker as never,
    [{ target: { type: Object, provider: { get: () => instance } }, events: new Map([['onCompleted', 'completed']]) }],
    log,
  )

  return { worker, log, instance, subscription }
}

describe('subscribe', () => {
  it('calls the method on its instance with what the event carries', async () => {
    const seen: unknown[] = []
    const { worker, instance, subscription } = setup(function (this: unknown, ...args) {
      seen.push(this, ...args)
    })

    worker.emit('completed', 'job', 'result')
    await subscription.settled()

    expect(seen).toEqual([instance, 'job', 'result'])
    expect(seen[0]).toBe(instance)
  })

  it.each([
    [
      'throws',
      (failure: Error) => () => {
        throw failure
      },
    ],
    ['rejects', (failure: Error) => () => Promise.reject(failure)],
  ])('logs a method that %s, where nothing could catch it', async (_how, methodOf) => {
    const failure = new Error('listener')
    const { worker, log, subscription } = setup(methodOf(failure))

    worker.emit('completed')
    await subscription.settled()

    expect(log.records).toHaveLength(1)
    expect(log.at('error')[0]!.fields).toMatchObject({ event: 'completed', method: 'onCompleted' })
    expect(log.at('error')[0]!.fields.err).toBe(failure)
  })

  it('logs an error the emitter reports, which would end the process with no listener', () => {
    const { worker, log } = setup(() => undefined)
    const failure = new Error('connection lost')

    worker.emit('error', failure)

    expect(log.records).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(failure)
  })

  it('settles only once every running method has ended, one that started meanwhile included', async () => {
    const gates = [deferred(), deferred()]
    let calls = 0
    const { worker, subscription } = setup(() => gates[calls++]!.promise)
    let settled = false

    worker.emit('completed')
    const done = subscription.settled().then(() => (settled = true))
    worker.emit('completed')
    gates[0]!.resolve()
    await new Promise(setImmediate)
    expect(settled).toBe(false)

    gates[1]!.resolve()
    await done
    expect(calls).toBe(2)
  })
})

describe('settledWithin', () => {
  it('tells work that ended in time from work that did not', async () => {
    await expect(settledWithin(Promise.resolve(), 10_000)).resolves.toBe(true)
    await expect(settledWithin(new Promise(() => undefined), 1)).resolves.toBe(false)
  })
})
