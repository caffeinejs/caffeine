import {
  CaffeineIoC,
  type Container,
  type Injection,
  type InjectionDescriptor,
  type InjectionResolverRef,
  type ObjectInjection,
  type ObjectInjections,
} from '@caffeinejs/di'
import { createWebApplication, type AnyRouter } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'

import { ErrTestClientAlreadyReady } from './error.js'
import type { TestApplication } from './types.js'

export interface HarnessInit {
  inject?: Record<string, unknown>
  bind?: (container: Container) => void
  container?: Container
  configure?: (app: TestApplication) => void
}

/** The application behind one test client: readied on first use, and closed once. */
export class Harness {
  readonly app: TestApplication
  readonly #overrides: Record<string, unknown>
  #restoreResolver: (() => void) | undefined
  #ready: Promise<void> | undefined
  #closed: Promise<void> | undefined

  private constructor(app: TestApplication, overrides: Record<string, unknown>) {
    this.app = app
    this.#overrides = overrides
  }

  /** Builds an application around routers the caller has not mounted anywhere. */
  static own(routers: readonly AnyRouter[], init: HarnessInit): Harness {
    // A container of our own, with decorators off: it never reads the process-wide registry every `@Controller` and
    // `@Injectable` writes itself into at class definition. Left to build its own, the application would route every
    // controller the test file happened to import. Passing `container` opts back in — `new CaffeineIoC()` registers
    // the decorated bindings as an application does.
    const container = init.container ?? new CaffeineIoC({ decorators: false })
    const app: TestApplication = createWebApplication({ adapter: node(), container })

    init.configure?.(app)

    // Mounted for effect, and the result dropped: `mount` re-types the application with the routes and
    // dependencies it just took on, which is exactly what a list of `Router<any, …>` cannot say anything useful
    // about. The client's own type argument carries that instead, and at run time `mount` returns this app.
    app.mount(...routers)

    const harness = new Harness(app, { ...init.inject })

    init.bind?.(app.container)
    harness.#interceptInjection()

    return harness
  }

  /** Drives an application the caller built, whose lifecycle still passes through the client. */
  static borrow(app: TestApplication, init: HarnessInit): Harness {
    const harness = new Harness(app, { ...init.inject })
    const started = isStarted(app)

    // The dependency bags are built while the application sets up, so a shim installed afterwards would be read
    // by nothing. Say so rather than accept the option and ignore it.
    if (started && Object.keys(harness.#overrides).length > 0) {
      throw new ErrTestClientAlreadyReady('inject')
    }

    if (started && init.bind !== undefined) {
      throw new ErrTestClientAlreadyReady('bind')
    }

    init.bind?.(app.container)
    harness.#interceptInjection()

    return harness
  }

  /** Readies the application, once, however many requests race for it. */
  bootstrap(): Promise<void> {
    this.#ready ??= this.app.bootstrap()
    return this.#ready
  }

  async request(input: Request | string | URL, init?: RequestInit): Promise<Response> {
    await this.bootstrap()
    return this.app.request(input, init)
  }

  /** Closes the application if this harness readied it, and gives the container its own resolver back. */
  close(): Promise<void> {
    this.#closed ??= this.#close()
    return this.#closed
  }

  async #close(): Promise<void> {
    try {
      // An application that was never readied has nothing to tear down, and closing it would run a drain and a
      // container dispose over a container that never initialized.
      if (this.#ready !== undefined) {
        await this.#ready.catch(() => undefined)
        await this.app.close()
      }
    } finally {
      this.#restoreResolver?.()
      this.#restoreResolver = undefined
    }
  }

  /** Answers each replaced name in the dependencies a route's handler is handed, until the client closes. */
  #interceptInjection(): void {
    const container = this.app.container
    const overrides = this.#overrides

    if (Object.keys(overrides).length === 0) {
      return
    }

    const original = container.resolver.bind(container)

    // On the instance, so deleting it gives the caller's container its own resolver back.
    container.resolver = function resolver<I extends Injection>(injection: I) {
      // Optional, so a replaced name may have no binding.
      const build = original(relaxOverridden(injection, overrides) as I)

      return () => {
        const bag = build()

        if (bag === null || typeof bag !== 'object') {
          return bag
        }

        // Wraps the bag, not a dependency: a class that reads a private field through a proxy throws.
        return new Proxy(bag as object, {
          get: (target, prop, receiver) =>
            typeof prop === 'string' && prop in overrides ? overrides[prop] : Reflect.get(target, prop, receiver),
        }) as ReturnType<typeof build>
      }
    } as Container['resolver']

    this.#restoreResolver = () => {
      delete (container as { resolver?: unknown }).resolver
    }
  }
}

/** Whether the application has already been set up. */
function isStarted(app: TestApplication): boolean {
  try {
    // Throws until `bootstrap()` has run.
    void app.routeGroups
    return true
  } catch {
    return false
  }
}

/** Marks every replaced name optional, leaving nested objects and the rest of the injection as they were. */
function relaxOverridden(injection: Injection, overrides: Record<string, unknown>): Injection {
  if (injection === null || typeof injection !== 'object' || !('resolvers' in injection)) {
    return injection
  }

  const descriptor = injection as InjectionDescriptor
  const resolvers = descriptor.resolvers

  if (resolvers === undefined) {
    return injection
  }

  let touched = false

  const relaxed: InjectionResolverRef[] = resolvers.map(resolver => {
    const children = (resolver.args as ObjectInjections | undefined)?.children

    if (children === undefined) {
      return resolver
    }

    const next: Record<string | symbol, ObjectInjection> = { ...children }

    for (const name of Object.keys(overrides)) {
      const child = next[name]

      if (child !== undefined && 'children' in child === false) {
        next[name] = { ...(child as InjectionDescriptor), optional: true }
        touched = true
      }
    }

    return touched ? { ...resolver, args: { ...(resolver.args as ObjectInjections), children: next } } : resolver
  })

  return touched ? { ...descriptor, resolvers: relaxed } : injection
}
