import type { AnySchema, InferSchema, InferWire } from '@caffeinejs/application/schema'
import type {
  BulkJobOptions,
  IQueueBackend,
  Job,
  JobSchedulerTemplateOptions,
  JobsOptions,
  Queue,
  RepeatOptions,
} from 'bullmq'

import { kKeys } from './symbols.js'

declare const kTypes: unique symbol

type Primitive = string | number | boolean | null | undefined

type NotJSON = bigint | symbol | ((...args: never[]) => unknown) | Date | Map<any, any> | Set<any> | Uint8Array

// `T` as JSON carries it back, so a type that does not survive no longer matches itself. A homomorphic mapped type
// rather than a list of the offending parts: a recursive payload would make that list circular.
type JSONForm<T> = unknown extends T
  ? T
  : T extends Primitive
    ? T
    : T extends NotJSON
      ? never
      : T extends readonly unknown[]
        ? { [K in keyof T]: JSONForm<Exclude<T[K], undefined>> }
        : { [K in keyof T]: JSONForm<T[K]> }

// A rest parameter nobody can fill is how a call is refused with a message.
type JSONCheck<T> = [T] extends [JSONForm<T>] ? [] : [error: { 'this type does not survive JSON': T }]

// The data sits in a tuple because `undefined` survives neither place: an element arrives as null, and a job with no
// data arrives with an empty object.
type JobCheck<D, R> = JSONCheck<{ data: [D]; result: R }>

type SchemaCheck<S extends AnySchema> = [InferWire<S, 'input'>] extends [InferSchema<S>]
  ? [InferSchema<S>] extends [InferWire<S, 'input'>]
    ? []
    : [error: { 'a job schema checks data, it does not convert it': InferSchema<S> }]
  : [error: { 'a job schema checks data, it does not convert it': InferSchema<S> }]

/** What {@link job} returns: the data and the result of one job, before it has a name. */
export interface JobDefinition<D, R> {
  readonly data?: AnySchema
  readonly [kTypes]?: [D, R]
}

/** One job of a contract: its name, its queue and its types. `@JobHandler` and `flow` take one. */
export interface JobRef<N extends string, D, R> {
  readonly name: N
  readonly queue: string
  readonly data?: AnySchema
  readonly [kTypes]?: [D, R]
}

export type JobDefinitions = Record<string, JobDefinition<any, any>>

export type JobRefs<S extends JobDefinitions> = {
  readonly [N in keyof S & string]: S[N] extends JobDefinition<infer D, infer R> ? JobRef<N, D, R> : never
}

/** A queue's contract: its name, and every job it carries under `jobs`. */
export interface QueueRef<S extends JobDefinitions = any> {
  readonly name: string
  readonly jobs: JobRefs<S>
  readonly [kKeys]: { readonly queue: symbol; readonly worker: symbol; readonly events: symbol }
}

/** The BullMQ `Job` a handler of `J` receives: `JobOf<typeof Emails.jobs.welcome>`. */
export type JobOf<J> = J extends JobRef<infer N, infer D, infer R> ? Job<D, R, N> : never

type DataOf<S extends JobDefinitions, N extends keyof S> = S[N] extends JobDefinition<infer D, any> ? D : never

// What suits every job `N` may name. For one name it is that job's data; for a union, the intersection of them all: the
// union of them would let a name chosen at run time carry another job's data.
type DataFor<S extends JobDefinitions, N extends keyof S> = {
  [K in N]: (data: DataOf<S, K>) => void
}[N] extends (data: infer D) => void
  ? D
  : never

type AnyJob<S extends JobDefinitions> = { [N in keyof S & string]: JobOf<JobRefs<S>[N]> }[keyof S & string]

type BulkEntry<S extends JobDefinitions> = {
  [N in keyof S & string]: { name: N; data: DataOf<S, N>; opts?: BulkJobOptions }
}[keyof S & string]

// One template per job `N` may name, so a name chosen at run time stays tied to its own data.
type SchedulerTemplate<S extends JobDefinitions, N extends keyof S & string> = {
  [K in N]: { name: K; data: DataOf<S, K>; opts?: JobSchedulerTemplateOptions }
}[N]

/** BullMQ's own `Queue`, with each job name tied to the data that job takes. */
export interface QueueView<S extends JobDefinitions> extends Queue<
  AnyJob<S>,
  any,
  string,
  any,
  any,
  keyof S & string,
  IQueueBackend
> {
  add<N extends keyof S & string>(name: N, data: DataFor<S, N>, opts?: JobsOptions): Promise<JobOf<JobRefs<S>[N]>>

  addBulk(jobs: BulkEntry<S>[]): Promise<AnyJob<S>[]>

  /** The template names its job: a scheduler's id is free text and says nothing about what it adds. */
  upsertJobScheduler<N extends keyof S & string>(
    id: string,
    repeat: Omit<RepeatOptions, 'key'>,
    template: SchedulerTemplate<S, N>,
  ): Promise<JobOf<JobRefs<S>[N]>>
}

/** The type to inject a contract's queue as: `TypedQueue<typeof Emails>`. */
export type TypedQueue<Q> = Q extends QueueRef<infer S> ? QueueView<S> : never

/** One function per job of a contract, as `b.worker(queue, handlers)` takes them. */
export type JobHandlers<S extends JobDefinitions> = {
  [N in keyof S & string]: S[N] extends JobDefinition<infer D, infer R>
    ? (job: Job<D, R, N>, token?: string, signal?: AbortSignal) => R | Promise<R>
    : never
}

// `NoInfer` in the results: inside `queue({ ... })` the parameter's `any` would otherwise become the types left out.

/**
 * Declares one job: the data it carries and what its handler returns.
 *
 * BullMQ stores both as JSON, so a type JSON does not carry back, such as a `Date`, does not compile.
 *
 * With a schema, the worker checks each job's data before the handler runs; `add()` does not. The handler gets what the
 * schema returned: it may have dropped a key it does not declare or trimmed a text, and a `$t` one reads `'12'` as the
 * number its type asks for. A schema whose result has another type than its input, through a transform, a codec or a
 * default, does not compile. Name the job's result next to the schema's type:
 * `job<typeof Resize, number>({ data: Resize })`.
 */
export function job<D, R = void>(...check: JobCheck<D, R>): JobDefinition<NoInfer<D>, NoInfer<R>>
export function job<S extends AnySchema, R = void>(
  options: { data: S },
  ...check: [...SchemaCheck<S>, ...JobCheck<InferSchema<S>, R>]
): JobDefinition<InferSchema<S>, NoInfer<R>>
export function job(options?: { data: AnySchema }): JobDefinition<unknown, unknown> {
  return options === undefined ? {} : { data: options.data }
}

/**
 * Declares a queue and the jobs it carries, once, for the code that adds them and the code that runs them.
 *
 * `name` is the queue's name in the store. Give each environment its own `prefix`, or its own `schema` on Postgres,
 * rather than its own contract. Share the object: the container tells two contracts apart even under one name, and the
 * store does not.
 *
 * @example
 * ```ts
 * export const Emails = queue('emails', {
 *   welcome: job<{ userID: string }>(),
 *   digest: job<{ day: string }, number>(),
 * })
 * ```
 */
export function queue<const S extends JobDefinitions>(name: string, jobs: S): QueueRef<S> {
  const refs = Object.fromEntries(
    Object.entries(jobs).map(([job, { data }]) => [
      job,
      Object.freeze(data === undefined ? { name: job, queue: name } : { name: job, queue: name, data }),
    ]),
  )

  return Object.freeze({
    name,
    jobs: Object.freeze(refs) as JobRefs<S>,
    [kKeys]: Object.freeze({
      queue: Symbol(`@caffeinejs/bullmq:queue:${name}`),
      worker: Symbol(`@caffeinejs/bullmq:worker:${name}`),
      events: Symbol(`@caffeinejs/bullmq:queue-events:${name}`),
    }),
  })
}
