import { $t } from '@caffeinejs/application/schema'
import type { Job } from 'bullmq'
import { expectTypeOf } from 'vitest'
import { z } from 'zod'

import { job, queue, type JobHandlers, type JobOf, type JobRef, type JobRefs, type TypedQueue } from './contract.js'

/**
 * A wrong job name, another job's data and a type JSON does not carry are refused where they are written. Nothing at
 * run time checks any of it, so `npm run test:typecheck` is the test.
 */

const Emails = queue('emails', {
  welcome: job<{ userID: string }>(),
  digest: job<{ day: string }, number>(),
})

declare const emails: TypedQueue<typeof Emails>

// Adding a job

expectTypeOf(emails.add('welcome', { userID: '1' })).resolves.toEqualTypeOf<Job<{ userID: string }, void, 'welcome'>>()
expectTypeOf(emails.add('digest', { day: 'monday' }, { delay: 10 }))
  .resolves.toHaveProperty('returnvalue')
  .toEqualTypeOf<number>()

// @ts-expect-error — the contract has no such job.
void emails.add('goodbye', { userID: '1' })

// @ts-expect-error — that is the data of `digest`.
void emails.add('welcome', { day: 'monday' })

// A name chosen at run time takes data that suits each job it may be.
declare const either: 'welcome' | 'digest'
void emails.add(either, { userID: '1', day: 'monday' })

// @ts-expect-error — `welcome` takes other data, and the name may be `welcome`.
void emails.add(either, { day: 'monday' })

void emails.addBulk([
  { name: 'welcome', data: { userID: '1' } },
  { name: 'digest', data: { day: 'monday' }, opts: { priority: 1 } },
])

// @ts-expect-error — that is the data of `digest`.
void emails.addBulk([{ name: 'welcome', data: { day: 'monday' } }])

// @ts-expect-error — the contract has no such job.
void emails.addBulk([{ name: 'goodbye', data: { userID: '1' } }])

// Scheduling a job

expectTypeOf(emails.upsertJobScheduler('any free text', { every: 1000 }, { name: 'digest', data: { day: 'monday' } }))
  .resolves.toHaveProperty('data')
  .toEqualTypeOf<{ day: string }>()

// @ts-expect-error — that is the data of `welcome`.
void emails.upsertJobScheduler('weekly', { every: 1000 }, { name: 'digest', data: { userID: '1' } })

// @ts-expect-error — the contract has no such job.
void emails.upsertJobScheduler('weekly', { every: 1000 }, { name: 'goodbye', data: { userID: '1' } })

// A template chosen at run time keeps its name and its data together.
declare const template: { name: 'welcome'; data: { userID: string } } | { name: 'digest'; data: { day: string } }
void emails.upsertJobScheduler('weekly', { every: 1000 }, template)

// @ts-expect-error — `welcome` takes other data, and the name may be `welcome`.
void emails.upsertJobScheduler('weekly', { every: 1000 }, { name: either, data: { day: 'monday' } })

// @ts-expect-error — the template names the job it adds.
void emails.upsertJobScheduler('digest', { every: 1000 }, { data: { day: 'monday' } })

// Everything else of BullMQ's queue

void emails.pause()
void emails.setGlobalConcurrency(1)
void emails.getJobCounts()

// Handlers

expectTypeOf<JobOf<typeof Emails.jobs.digest>>().toEqualTypeOf<Job<{ day: string }, number, 'digest'>>()
expectTypeOf(Emails.jobs.welcome).toEqualTypeOf<JobRef<'welcome', { userID: string }, void>>()

const handlers: JobHandlers<(typeof Emails)['jobs'] extends JobRefs<infer S> ? S : never> = {
  welcome: job => {
    expectTypeOf(job.data).toEqualTypeOf<{ userID: string }>()
  },
  digest: job => job.data.day.length,
}
void handlers

// A type nobody gave is not `any`, inside a contract too.
const Untyped = queue('untyped', { ping: job() })
expectTypeOf<JobOf<typeof Untyped.jobs.ping>['data']>().toBeUnknown()
expectTypeOf<JobOf<typeof Untyped.jobs.ping>['returnvalue']>().toEqualTypeOf<void>()

// Types JSON does not carry back

interface Node {
  name: string
  children: Node[]
}

job<unknown>()
job<any>()
job<Node>()
job<Node, Node>()
job<{ tags?: readonly string[]; at: string | null; size: [number, number] }>()

job<[name: string, size?: number]>()

// @ts-expect-error — an element that is undefined arrives as null.
job<(string | undefined)[]>()

// @ts-expect-error — in an object too.
job<{ names: (string | undefined)[] }>()

// @ts-expect-error — no data arrives as an empty object.
job<undefined>()

// @ts-expect-error — a date arrives as a string.
job<{ at: Date }>()

// @ts-expect-error — a result is stored as JSON too.
job<{ a: string }, Date>()

// @ts-expect-error — an unknown payload does not hide the result.
job<unknown, Date>()

// @ts-expect-error — a map arrives as an empty object.
job<{ nested: { seen?: Map<string, string> }[] }>()

// @ts-expect-error — JSON refuses a bigint.
job<{ id: bigint }>()

// Schemas

const zodResize = z.object({ url: z.url(), width: z.number() })
const typeBoxResize = $t.Object({ url: $t.String(), width: $t.Number() })

const Media = queue('media', {
  zod: job({ data: zodResize }),
  zodWithResult: job<typeof zodResize, number>({ data: zodResize }),
  typebox: job({ data: typeBoxResize }),
  typeboxWithResult: job<typeof typeBoxResize, number>({ data: typeBoxResize }),
})

interface Resize {
  url: string
  width: number
}

expectTypeOf<JobOf<typeof Media.jobs.zod>['data']>().toEqualTypeOf<Resize>()
expectTypeOf<JobOf<typeof Media.jobs.zod>['returnvalue']>().toEqualTypeOf<void>()
expectTypeOf<JobOf<typeof Media.jobs.zodWithResult>['data']>().toEqualTypeOf<Resize>()
expectTypeOf<JobOf<typeof Media.jobs.zodWithResult>['returnvalue']>().toEqualTypeOf<number>()
expectTypeOf<JobOf<typeof Media.jobs.typebox>['data']>().toEqualTypeOf<Resize>()
expectTypeOf<JobOf<typeof Media.jobs.typebox>['returnvalue']>().toEqualTypeOf<void>()
expectTypeOf<JobOf<typeof Media.jobs.typeboxWithResult>['data']>().toEqualTypeOf<Resize>()
expectTypeOf<JobOf<typeof Media.jobs.typeboxWithResult>['returnvalue']>().toEqualTypeOf<number>()

// @ts-expect-error — a transform gives the handler another type than `add` took.
job({ data: z.object({ at: z.string().transform(text => new Date(text)) }) })

// @ts-expect-error — so does a default.
job({ data: z.object({ width: z.number().default(10) }) })

// @ts-expect-error — and a codec.
job({ data: $t.Object({ ttl: $t.Duration() }) })

// @ts-expect-error — the result of a job with a schema is stored as JSON too.
job<typeof zodResize, Date>({ data: zodResize })
