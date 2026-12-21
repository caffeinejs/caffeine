import type { Logger } from '@caffeinejs/application/logger'
import {
  type Binding,
  bindScope,
  type Container,
  contextKey,
  type ContextKey,
  ContextStorage,
  ErrNoContextStorage,
  ErrOutOfScope,
  ExecutionContext,
  type Factory,
  type InjectionToken,
  type NamedToken,
  type ResolutionContext,
  type Scope,
  Scopes,
  token,
} from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'
import type { Job } from 'bullmq'

/**
 * The scope of one job: a component bound in it has one instance per job, shared by the processor and everything the
 * job resolves, and its `onDestroy` runs when the job ends, in reverse creation order. A failing `onDestroy` is logged
 * and the job keeps its outcome.
 *
 * A singleton takes a job-scoped component through `$i.provide(...)`. Resolving one outside a job throws
 * `ErrOutOfScope`. The scope needs a context storage: a binding in it fails start-up without one. Each job starts from
 * an empty frame, so slots set by the code that started the application are not visible in it.
 *
 * A job-scoped instance lives until its job ends: `container.resetInstance()` leaves it as it is.
 *
 * `@JobScoped()` is the decorator form, see {@link JobScoped}. The token is for `@Lifetime(...)` and for
 * `.lifetime(JobScope)` on a binding.
 *
 * @example
 * ```ts
 * @Injectable([IJob()])
 * @Lifetime(JobScope)
 * class Tenant {
 *   constructor(private readonly job: IJob) {}
 * }
 *
 * @QueueProcessor(Emails, [Tenant])
 * @Lifetime(JobScope)
 * class EmailProcessor {
 *   constructor(private readonly tenant: Tenant) {}
 * }
 * ```
 */
export const JobScope: NamedToken<Scope> = token<Scope>(Symbol('@caffeinejs/bullmq:scope.job'))

const kJob = token<Job>(Symbol('@caffeinejs/bullmq:job'))

/** The key of a container's job scope object. Not part of the package entry. */
export const kJobScope = token<BullMQJobScope>(Symbol('@caffeinejs/bullmq:job-scope'))

export type IJob = Job

/**
 * The key of the job being run.
 *
 * A processor and what it injects are built before the job's data is checked against its schema. Read `job.data` in a
 * method the handler calls, not in a constructor: a constructor sees the data as it was stored, and runs for a job
 * the check then refuses.
 *
 * @throws {@link ErrOutOfScope} outside a job.
 */
export function IJob(): NamedToken<Job> {
  return kJob
}

interface RegisteredDestroy {
  instance: unknown
  destroy: (instance: never) => void | Promise<void>
}

/** What one job built. */
class JobBlock {
  /** The job being run, and `undefined` once it has ended. */
  job: Job | undefined
  readonly #instances = new Map<number, unknown>()
  #destroys: RegisteredDestroy[] = []

  constructor(job: Job) {
    this.job = job
  }

  has(id: number): boolean {
    return this.#instances.has(id)
  }

  get<T>(id: number): T {
    return this.#instances.get(id) as T
  }

  set(id: number, instance: unknown, destroy?: (instance: never) => void | Promise<void>): void {
    this.#instances.set(id, instance)
    if (destroy !== undefined) {
      this.#destroys.push({ instance, destroy })
    }
  }

  /** Runs the destroy hooks in reverse creation order, one at a time. Returns what they threw. */
  async destroy(): Promise<unknown[]> {
    this.job = undefined

    const seen = new Set<object>()
    const errors: unknown[] = []

    for (let i = this.#destroys.length - 1; i >= 0; i--) {
      const { instance, destroy } = this.#destroys[i]!

      if (instance !== null && (typeof instance === 'object' || typeof instance === 'function')) {
        if (seen.has(instance)) {
          continue
        }

        seen.add(instance)
      }

      try {
        await destroy(instance as never)
      } catch (err) {
        errors.push(err)
      }
    }

    this.#instances.clear()
    this.#destroys = []

    return errors
  }
}

export class BullMQJobScope implements Scope {
  readonly #container: Container
  #storage?: ContextStorage
  readonly #key: ContextKey<JobBlock> = contextKey<JobBlock>('@caffeinejs/bullmq:job-scope')

  constructor(container: Container) {
    this.#container = container
  }

  get lazy(): boolean {
    return true
  }

  get durable(): boolean {
    return false
  }

  /** Runs `work` as one job: in a frame of its own, with what it built destroyed once it has settled. */
  run<T>(job: Job, log: Logger, work: () => Promise<T>): Promise<T> {
    this.#storage ??= this.#container.getOptional(ContextStorage)
    if (this.#storage === undefined) {
      return work()
    }

    const block = new JobBlock(job)

    return this.#storage.run(ExecutionContext.ROOT.with(this.#key, block), async () => {
      try {
        return await work()
      } finally {
        for (const err of await block.destroy()) {
          // The job is over: its outcome is the handler's, not the cleanup's.
          log.error({ err }, 'Cannot destroy a job-scoped component')
        }
      }
    })
  }

  // Only the `IJob()` binding calls it, from inside `provide`, which has already thrown when no job is open.
  job(): Job {
    return this.#block()!.job!
  }

  provide<T>(ctx: ResolutionContext, factory: Factory<T>): T {
    const block = this.#block()

    if (block === undefined) {
      throw new ErrOutOfScope(
        errMessage(`Cannot access key "${nameOf(ctx.key)}" outside of a job`)
          .reference('@caffeinejs/di', ErrOutOfScope)
          .build(),
      )
    }

    if (block.job === undefined) {
      throw new ErrOutOfScope(
        errMessage(`Cannot access key "${nameOf(ctx.key)}": the job it belongs to has already ended`)
          .reference('@caffeinejs/di', ErrOutOfScope)
          .build(),
      )
    }

    // Asked of the map, not of the value: a factory may return `undefined`, and is still called once per job.
    if (block.has(ctx.binding.id)) {
      return block.get<T>(ctx.binding.id)
    }

    const made = factory(ctx)
    block.set(ctx.binding.id, made, ctx.binding.preDestroy)

    return made
  }

  // What a job built is the job's to destroy: the container is shown none of it, so a reset of the key destroys nothing.
  cachedInstance<T>(_binding: Binding<T>): T | undefined {
    return undefined
  }

  reset(): void {
    // noop
  }

  clear(): void {
    // noop
  }

  instances(): Iterable<never> {
    return []
  }

  configure(binding: Binding): void {
    // The job's own binding is in every container: only a binding an application puts in the scope needs a storage.
    if (binding.ctx?.key === kJob) {
      return
    }

    if (!this.#container.has(ContextStorage)) {
      throw new ErrNoContextStorage(`use the job scope for "${nameOf(binding.ctx?.key)}"`)
    }
  }

  #block(): JobBlock | undefined {
    this.#storage ??= this.#container.getOptional(ContextStorage)

    return this.#storage?.getStore()?.get(this.#key)
  }
}

function nameOf(key: InjectionToken | undefined): string {
  return typeof key === 'function' ? key.name : String(key)
}

bindScope(JobScope, container => {
  const scope = new BullMQJobScope(container)

  // Here, once per container: an application may install several BullMQ instances.
  container.bind(kJobScope, t => t.toValue(scope).lifetime(Scopes.SINGLETON).byPassPostProcessors().internal())
  container.bind(kJob, t =>
    t
      .toFunction(() => scope.job(), [])
      .lifetime(JobScope)
      .byPassPostProcessors()
      .internal(),
  )

  return scope
})
