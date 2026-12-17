import { $t } from '@caffeinejs/application/schema'
import { DelayedError, type Job, RateLimitError, UnrecoverableError, WaitingChildrenError, WaitingError } from 'bullmq'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import type { JobProcessor } from '../config.js'
import { job, queue, type QueueRef } from '../contract.js'
import { ErrBullMQInvalidJobData, ErrBullMQUnknownJob } from '../errors.js'
import { RecordingLogger } from '../log.testkit.js'
import { createDispatcher, type DispatcherOptions } from './dispatcher.js'
import type { Instance } from './instance.js'
import type { ClassWork, FunctionWork } from './plan.js'

const Emails = queue('emails', { welcome: job() })

const options: DispatcherOptions = {
  around: [],
  notRetryable: [],
  log: new RecordingLogger(),
  stopping: () => false,
}

function stub(name = 'welcome', data: unknown = {}) {
  const moveToWait = vi.fn(async (_token?: string) => 0)
  return { job: { name, data, moveToWait } as unknown as Job, moveToWait }
}

function functions(handler: JobProcessor): FunctionWork {
  return { kind: 'functions', handlers: new Map([['welcome', handler]]) }
}

/** A class whose `welcome` method runs `handler`, with an error method per entry of `errors`. */
function classOf(handler: JobProcessor, errors: [Function, (...args: any[]) => unknown][] = []) {
  const instances: Instance[] = []
  const destroyed: Instance[] = []
  const work: ClassWork = {
    kind: 'class',
    target: {
      type: Object,
      provider: {
        get: () => {
          const instance: Instance = { welcome: handler }
          errors.forEach(([, method], index) => (instance[`on${index}`] = method))
          instances.push(instance)
          return instance
        },
      },
      destroy: instance => void destroyed.push(instance),
    },
    handlers: new Map([['welcome', 'welcome']]),
    errors: new Map(errors.map(([type], index) => [type, `on${index}`])),
    events: new Map(),
  }

  return { work, instances, destroyed }
}

function dispatcher(
  work: ClassWork | FunctionWork,
  given: Partial<DispatcherOptions> = {},
  contract: QueueRef = Emails,
) {
  const plan = { queue: contract, owner: 'EmailProcessor', settings: {}, notRetryable: [], work }
  return createDispatcher(plan, { ...options, ...given })
}

function aborted(): AbortSignal {
  return AbortSignal.abort('stopping')
}

describe('dispatch', () => {
  it('hands the handler the job, the token and the signal, and returns its result', async () => {
    const { job } = stub()
    const { signal } = new AbortController()

    for (const work of [functions, (handler: JobProcessor) => classOf(handler).work]) {
      const handler = vi.fn(async () => 'sent')

      await expect(dispatcher(work(handler))(job, 'token', signal)).resolves.toBe('sent')
      expect(handler).toHaveBeenCalledExactlyOnceWith(job, 'token', signal)
    }
  })

  // BullMQ creates no signal for a processor that declares fewer.
  it('declares three parameters, wrapped or not', () => {
    const wrap =
      (next: JobProcessor): JobProcessor =>
      (...args) =>
        next(...args)

    expect(dispatcher(functions(async () => undefined))).toHaveLength(3)
    expect(
      dispatcher(
        functions(async () => undefined),
        { around: [wrap] },
      ),
    ).toHaveLength(3)
  })

  it('fails a job whose name the contract does not declare', async () => {
    const { work } = classOf(async () => undefined)

    await expect(dispatcher(work)(stub('goodbye').job)).rejects.toBeInstanceOf(ErrBullMQUnknownJob)
    await expect(dispatcher(work)(stub('constructor').job)).rejects.toBeInstanceOf(ErrBullMQUnknownJob)
  })
})

describe('schema', () => {
  it.each([
    ['zod', z.object({ user: z.object({ ids: z.array(z.string()) }) })],
    ['typebox', $t.Object({ user: $t.Object({ ids: $t.Array($t.Object({ id: $t.String() })) }) })],
  ])('refuses the wrong data of a %s schema before the handler runs, naming the path', async (vendor, data) => {
    const Checked = queue('checked', { welcome: job<any>({ data } as never) } as never)
    const handler = vi.fn(async () => undefined)
    const run = dispatcher(functions(handler), {}, Checked)

    const error = await run(stub('welcome', { user: { ids: [{}] } }).job).catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(ErrBullMQInvalidJobData)
    expect((error as ErrBullMQInvalidJobData).issues.map(({ path }) => path)).toEqual([
      vendor === 'zod' ? 'user.ids.0' : 'user.ids.0.id',
    ])
    expect(handler).not.toHaveBeenCalled()
  })

  it('names no path when the data as a whole is wrong, such as a text where an object belongs', async () => {
    const Checked = queue('checked', { welcome: job({ data: z.object({ id: z.string() }) }) })
    const run = dispatcher(
      functions(async () => undefined),
      {},
      Checked,
    )

    const error = await run(stub('welcome', 'text').job).catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(ErrBullMQInvalidJobData)
    expect((error as ErrBullMQInvalidJobData).issues.map(({ path }) => path)).toEqual([''])
  })

  it('reads every path Standard Schema allows: keys as objects, and none at all', async () => {
    const issues = [{ message: 'not an id', path: [{ key: 'user' }, { key: 'ids' }, 0] }, { message: 'not complete' }]
    const data = { '~standard': { version: 1, vendor: 'other', validate: () => ({ issues }) } }
    const Checked = queue('checked', { welcome: job<any>({ data } as never) } as never)
    const run = dispatcher(
      functions(async () => undefined),
      {},
      Checked,
    )

    const error = await run(stub().job).catch((thrown: unknown) => thrown)

    expect((error as ErrBullMQInvalidJobData).issues).toEqual([
      { path: 'user.ids.0', message: 'not an id' },
      { path: '', message: 'not complete' },
    ])
  })

  it('hands the handler what the schema returned', async () => {
    const Checked = queue('checked', { welcome: job({ data: z.object({ id: z.string() }) }) })
    const { job: added } = stub('welcome', { id: '1', extra: true })
    const run = dispatcher(
      functions(async job => job.data as unknown),
      {},
      Checked,
    )

    await expect(run(added)).resolves.toEqual({ id: '1' })
  })
})

describe('error methods', () => {
  class ErrBase extends Error {}
  class ErrNear extends ErrBase {}

  it('calls the one of the nearest error class, on the instance that ran the job, before it is destroyed', async () => {
    const failure = new ErrNear('failed')
    const { job } = stub()
    const far = vi.fn()
    const seen: unknown[] = []
    const { work, instances, destroyed } = classOf(
      () => Promise.reject(failure),
      [
        [Error, far],
        [
          ErrBase,
          function (this: unknown, ...args: unknown[]) {
            seen.push(this, destroyed.length, ...args)
          },
        ],
      ],
    )

    await expect(dispatcher(work)(job, 'token')).rejects.toBe(failure)
    expect(seen).toEqual([instances[0], 0, job, failure, 'token'])
    expect(seen[3]).toBe(failure)
    expect(far).not.toHaveBeenCalled()
    expect(instances).toHaveLength(1)
    expect(destroyed).toEqual(instances)
  })

  it('replaces the error with the one the method throws', async () => {
    const delayed = new DelayedError()
    const { work } = classOf(() => Promise.reject(new ErrNear('failed')), [[ErrNear, () => Promise.reject(delayed)]])

    await expect(dispatcher(work)(stub().job)).rejects.toBe(delayed)
  })

  it.each(['bounced', undefined])('are not called for a rejection with %s, which is no error', async reason => {
    const onError = vi.fn()
    const { work } = classOf(() => Promise.reject(reason), [[Error, onError]])

    await expect(dispatcher(work, { notRetryable: [Error] })(stub().job)).rejects.toBe(reason)
    expect(onError).not.toHaveBeenCalled()
  })

  it('sees a job no handler could run', async () => {
    const onError = vi.fn()
    const { work } = classOf(async () => undefined, [[ErrBullMQUnknownJob, onError]])

    await expect(dispatcher(work)(stub('goodbye').job)).rejects.toBeInstanceOf(ErrBullMQUnknownJob)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it.each([new DelayedError(), new WaitingError(), new WaitingChildrenError(), new RateLimitError()])(
    'leaves %s alone: the job moved, it did not fail',
    async moved => {
      const onError = vi.fn()
      const { work } = classOf(() => Promise.reject(moved), [[Error, onError]])

      await expect(dispatcher(work, { notRetryable: [Error] })(stub().job)).rejects.toBe(moved)
      expect(onError).not.toHaveBeenCalled()
    },
  )

  it('recognizes a control error of another copy of BullMQ, as BullMQ does', async () => {
    const moved = Object.assign(new Error('moved'), { name: 'DelayedError' })
    const { work } = classOf(() => Promise.reject(moved))

    await expect(dispatcher(work, { notRetryable: [Error] })(stub().job)).rejects.toBe(moved)
  })
})

describe('notRetryable', () => {
  class ErrBounced extends Error {}

  it('makes an error permanent and keeps the original as its cause', async () => {
    const failure = new ErrBounced('bounced')
    const run = dispatcher(
      functions(() => Promise.reject(failure)),
      { notRetryable: [ErrBounced] },
    )

    const error = (await run(stub().job).catch((thrown: unknown) => thrown)) as Error

    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error.cause).toBe(failure)
    expect(error.stack).toBe(failure.stack)
  })

  it('adds the errors of the processor to those of the instance, and leaves the others retryable', async () => {
    const other = new TypeError('other')
    const work = functions(job => Promise.reject(job.data as Error))
    const run = createDispatcher(
      { queue: Emails, owner: 'EmailProcessor', settings: {}, notRetryable: [ErrBounced], work },
      { ...options, notRetryable: [RangeError] },
    )

    await expect(run(stub('welcome', new ErrBounced()).job)).rejects.toBeInstanceOf(UnrecoverableError)
    await expect(run(stub('welcome', new RangeError()).job)).rejects.toBeInstanceOf(UnrecoverableError)
    await expect(run(stub('welcome', other).job)).rejects.toBe(other)
  })
})

describe('around', () => {
  it('wraps every job, the first registered outermost', async () => {
    const trace: string[] = []
    const wrap =
      (name: string) =>
      (next: JobProcessor): JobProcessor =>
      async (...args) => {
        trace.push(`${name} in`)
        const result = await next(...args)
        trace.push(`${name} out`)
        return result
      }
    const run = dispatcher(
      functions(async () => void trace.push('handler')),
      { around: [wrap('outer'), wrap('inner')] },
    )

    await run(stub().job)

    expect(trace).toEqual(['outer in', 'inner in', 'handler', 'inner out', 'outer out'])
  })

  it('can answer without running the handler, and can turn an error into another', async () => {
    const handler = vi.fn(async () => 'handled')
    const answered = dispatcher(functions(handler), { around: [() => async () => 'cached'] })
    const translated = dispatcher(functions(handler), {
      around: [() => () => Promise.reject(new RangeError())],
      notRetryable: [RangeError],
    })

    await expect(answered(stub().job)).resolves.toBe('cached')
    await expect(translated(stub().job)).rejects.toBeInstanceOf(UnrecoverableError)
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('shutdown', () => {
  it('puts an aborted job back in its queue, past every error rule', async () => {
    const onError = vi.fn()
    const { job, moveToWait } = stub()
    const { work } = classOf(() => Promise.reject(new Error('aborted')), [[Error, onError]])
    const run = dispatcher(work, { stopping: () => true, notRetryable: [Error] })

    await expect(run(job, 'token', aborted())).rejects.toBeInstanceOf(WaitingError)
    expect(moveToWait).toHaveBeenCalledExactlyOnceWith('token')
    expect(onError).not.toHaveBeenCalled()
  })

  it('keeps the result of a job that finished in spite of the abort', async () => {
    const { job, moveToWait } = stub()
    const run = dispatcher(
      functions(async () => 'sent'),
      { stopping: () => true },
    )

    await expect(run(job, 'token', aborted())).resolves.toBe('sent')
    expect(moveToWait).not.toHaveBeenCalled()
  })

  it.each([
    ['a job cancelled while the worker runs', false, aborted()],
    ['a job that failed before its abort', true, new AbortController().signal],
  ])('fails %s', async (_case, stopping, signal) => {
    const failure = new Error('failed')
    const { job, moveToWait } = stub()
    const run = dispatcher(
      functions(() => Promise.reject(failure)),
      { stopping: () => stopping },
    )

    await expect(run(job, 'token', signal)).rejects.toBe(failure)
    expect(moveToWait).not.toHaveBeenCalled()
  })
})
