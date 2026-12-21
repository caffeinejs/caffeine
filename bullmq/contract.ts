import type { AnySchema, InferSchema, InferWire } from '@caffeinejs/application/schema'
import type {
  BulkJobOptions,
  IQueueBackend,
  Job,
  JobSchedulerTemplateOptions,
  JobsOptions,
  Queue,
  QueueEventsListener,
  QueueEventsProducer,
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
  readonly [kTypes]: [D, R]
}

export type JobDefinitions = Record<string, JobDefinition<any, any>>

export type JobRefs<S extends JobDefinitions> = {
  readonly [N in keyof S & string]: S[N] extends JobDefinition<infer D, infer R> ? JobRef<N, D, R> : never
}

declare const kEvent: unique symbol

/** What {@link event} returns: the fields of one custom event, before it has a name. */
export interface EventDefinition<F> {
  readonly [kEvent]: F
}

/** One custom event of a contract: its name and its queue. `@OnQueueEvent` takes one. */
export interface EventRef<N extends string, F> {
  readonly name: N
  readonly queue: string
  readonly [kEvent]: F
}

export type EventDefinitions = Record<string, EventDefinition<any>>

export type EventRefs<E extends EventDefinitions> = {
  readonly [N in keyof E & string]: E[N] extends EventDefinition<infer F> ? EventRef<N, F> : never
}

type FieldsCheck<F> = [F] extends [{ [K in keyof F]-?: string }]
  ? [Extract<keyof F, 'event' | 'eventName'>] extends [never]
    ? []
    : [error: { 'BullMQ uses this field name': Extract<keyof F, 'event' | 'eventName'> }]
  : [error: { 'an event field is a required string: the store keeps each one as text': F }]

/**
 * Declares one custom event and its fields. Every field is a required string: the store keeps each one as text.
 */
export function event<F extends object = {}>(..._check: FieldsCheck<F>): EventDefinition<NoInfer<F>> {
  return {} as EventDefinition<F>
}

// Names BullMQ or Node already give a meaning to on a `QueueEvents`.
type TakenName = keyof QueueEventsListener | 'newListener' | 'removeListener'

/** A queue's contract: its name, and every job it carries under `jobs`. */
export interface QueueRef<S extends JobDefinitions = any, E extends EventDefinitions = any> {
  readonly name: string
  readonly jobs: JobRefs<S>
  readonly events: EventRefs<E>
  readonly [kKeys]: {
    readonly queue: symbol
    readonly worker: symbol
    readonly events: symbol
    readonly producer: symbol
  }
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

type FieldsOf<D> = D extends EventDefinition<infer F> ? F : never

// One member per event, so a name chosen at run time stays tied to its own fields. No `event`: BullMQ would publish
// under the name it holds.
type PublishedEvent<E extends EventDefinitions> = {
  [K in keyof E & string]: { eventName: K; event?: never } & FieldsOf<E[K]>
}[keyof E & string]

/** BullMQ's own `QueueEventsProducer`, with each event name tied to its fields. */
export interface QueueEventsProducerView<E extends EventDefinitions> extends QueueEventsProducer<IQueueBackend> {
  // A property, not a method: its parameter is then checked one way, so two contracts' producers do not mix.
  readonly publishEvent: (event: PublishedEvent<E>, maxEvents?: number) => Promise<void>
}

/** The type to inject a contract's events producer as: `TypedQueueEventsProducer<typeof Emails>`. */
export type TypedQueueEventsProducer<Q> = Q extends QueueRef<any, infer E> ? QueueEventsProducerView<E> : never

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
 * `events` declares the custom events the queue publishes. An event named like one of BullMQ's, such as `completed`,
 * does not compile.
 *
 * @example
 * ```ts
 * export const Emails = queue(
 *   'emails',
 *   {
 *     welcome: job<{ userID: string }>(),
 *     digest: job<{ day: string }, number>(),
 *   },
 *   { events: { sent: event<{ to: string }>() } },
 * )
 * ```
 */
export function queue<const S extends JobDefinitions, const E extends EventDefinitions = {}>(
  name: string,
  jobs: S,
  options?: { events?: E & { [K in keyof E & TakenName]: never } },
): QueueRef<S, E> {
  const refs = Object.fromEntries(
    Object.entries(jobs).map(([job, { data }]) => [
      job,
      Object.freeze(data === undefined ? { name: job, queue: name } : { name: job, queue: name, data }),
    ]),
  )

  const eventRefs = Object.fromEntries(
    Object.keys(options?.events ?? {}).map(key => [key, Object.freeze({ name: key, queue: name })]),
  )

  return Object.freeze({
    name,
    jobs: Object.freeze(refs) as JobRefs<S>,
    events: Object.freeze(eventRefs) as EventRefs<E>,
    [kKeys]: Object.freeze({
      queue: Symbol(`@caffeinejs/bullmq:queue:${name}`),
      worker: Symbol(`@caffeinejs/bullmq:worker:${name}`),
      events: Symbol(`@caffeinejs/bullmq:queue-events:${name}`),
      producer: Symbol(`@caffeinejs/bullmq:queue-events-producer:${name}`),
    }),
  })
}
