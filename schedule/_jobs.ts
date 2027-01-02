import type { ConfigSnapshot } from '@caffeinejs/application/config'
import { type Binding, type Container, reflect, Scopes } from '@caffeinejs/di'
import { formatDuration } from '@caffeinejs/std/duration'

import { everyCron } from './cron.js'
import {
  Cron,
  type CronDefinition,
  type CronSettings,
  Every,
  type EveryDefinition,
  type EverySettings,
  kScheduledJobs,
} from './decorators.js'
import { type ErrorHandlers, ownHandlers, sharedHandlers, UseJobErrorHandler } from './error_handler.js'
import { refused } from './errors.js'
import type { CaffeineScheduler, RunContext } from './scheduler.js'

type Instance = Record<string | symbol, (run: RunContext, second: any) => any>

/** Gives the scheduler the jobs of every `@ScheduledJobs` class, without building any. */
export function planJobs(
  container: Pick<Container, 'getBindingsByLabel' | 'getBinding' | 'wrapBinding'>,
  config: ConfigSnapshot<unknown>,
  scheduler: CaffeineScheduler,
): void {
  const owners = new Map<string, string>()

  for (const { binding } of container.getBindingsByLabel(kScheduledJobs)) {
    // Set: `@ScheduledJobs` labels only the binding of a class.
    const type = binding.type!

    // Each kind reads its settings in its own way, once the job has passed the checks below.
    const jobs = [
      ...Array.from(reflect.members(type, Cron), ([method, definition]) => ({
        method,
        name: definition.name,
        settings: () => cronSettings(definition, config),
      })),
      ...Array.from(reflect.members(type, Every), ([method, definition]) => ({
        method,
        name: definition.name,
        settings: () => everySettings(definition, config),
      })),
    ]
    const provider = container.wrapBinding(binding as Binding<Instance>)
    let classHandlers: ErrorHandlers[] | undefined

    for (const { method, name, settings } of jobs) {
      const owner = `${type.name}.${String(method)}`

      if (binding.scopeID !== Scopes.SINGLETON) {
        throw refused(`Cannot schedule job "${name}": "${type.name}" is not a singleton`, [
          'Give the class @Lifetime(Scopes.SINGLETON)',
          'Or inject what must be new for each run with $i.provide(...) and get it inside the method',
        ])
      }

      const first = owners.get(name)
      if (first !== undefined) {
        throw refused(`Cannot schedule job "${name}": both "${first}" and "${owner}" declare it`, [
          'Give each job a name of its own',
          'Or decorate only one of the classes with @ScheduledJobs, when both inherit the job',
        ])
      }
      owners.set(name, owner)

      const { expression, options, timing } = settings()

      classHandlers ??= [
        ownHandlers(type, () => provider.get()),
        sharedHandlers(container, reflect.get(type, UseJobErrorHandler) ?? [], type.name),
      ]
      const handlers = [
        sharedHandlers(container, reflect.get(type, UseJobErrorHandler, method) ?? [], owner),
        ...classHandlers,
      ]

      const work = (run: RunContext, context: unknown) => provider.get()[method]!(run, context)
      scheduler.register(name, expression, work, options, handlers, timing)
    }
  }
}

function cronSettings(definition: CronDefinition, config: ConfigSnapshot<unknown>) {
  const given = definition.expression === undefined ? {} : { expression: definition.expression }
  const { expression, ...options } = settle<CronSettings<any>>(given, definition.options, config)

  return { expression, options, timing: undefined }
}

function everySettings(definition: EveryDefinition, config: ConfigSnapshot<unknown>) {
  const given = definition.interval === undefined ? {} : { interval: definition.interval }
  // One by one: an object shared with a cron job may carry its settings.
  const { interval, paused, maxRuns, startAt, stopAt, protect, unref, context, lock } = settle<EverySettings<any>>(
    given,
    definition.options,
    config,
  )

  const every = everyCron(interval, startAt)
  if (every === undefined) {
    const text = typeof interval === 'number' ? formatDuration(interval) : String(interval)
    throw refused(
      `Cannot schedule job "${definition.name}": interval "${text}" is not a positive number of whole seconds`,
      ['Pass a duration such as 5 * Minute'],
    )
  }

  return {
    expression: every.expression,
    options: { paused, maxRuns, startAt, stopAt, protect, unref, context, lock },
    timing: { ...every.options, timezone: 'UTC' },
  }
}

// The settings a decorator gives: as they are, or written by a callback onto what was given beside it.
function settle<S extends object>(
  given: Partial<S>,
  own: object | ((settings: S, kit: { config: ConfigSnapshot<any> }) => void) | undefined,
  config: ConfigSnapshot<unknown>,
): S {
  if (typeof own !== 'function') {
    return { ...own, ...given } as S
  }
  const settings = { ...given } as S
  ;(own as (settings: S, kit: { config: ConfigSnapshot<any> }) => void)(settings, { config })

  return settings
}
