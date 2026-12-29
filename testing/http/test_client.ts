import { brewer, type BrewClient, type BrewOptions, type Requestable } from '@caffeinejs/brewer'
import type { Container } from '@caffeinejs/di'
import { Router, type AnyRouter, type DepsOf } from '@caffeinejs/http'

import { Harness } from './_test_app.js'
import { ErrTestClientTarget } from './error.js'
import type { TestApplication } from './types.js'

/**
 * How the client shapes the requests it sends: the options of {@link brewer}, all but `fetch`. `$fetch` uses none of
 * them.
 */
export type FetchOptions = Omit<BrewOptions, 'fetch'>

/** What a client over any target takes. */
export interface AppTestClientOptions<D> extends FetchOptions {
  /**
   * Replaces dependencies by the name `.inject()` gives them, in every route this client reaches. A partial fake is
   * accepted.
   *
   * @example
   * ```ts
   * const client = testClient(users, { inject: { userRepository: mock } })
   * ```
   */
  inject?: Injectable<D>

  /** Binds into the container before the application is readied. */
  bind?: (container: Container) => void
}

/** What a client over routers additionally takes, since it is the one building their application. */
export interface TestClientOptions<D> extends AppTestClientOptions<D> {
  /** The container the routers resolve against — a `newTestContainer()` build, or any other. */
  container?: Container

  /** The application, before it is readied: authentication, authorization, guards, cache, features. */
  configure?: (app: TestApplication) => void
}

/** What the client offers besides the routes: the application it drives, and its lifecycle. */
export interface TestClientControls {
  /** The application behind the client. Still configurable until the first request readies it. */
  readonly $app: TestApplication

  readonly $container: Container

  /**
   * Sends a request by path, for what the typed routes cannot say. The client's headers, interceptors and authenticator
   * do not apply.
   */
  $fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>

  /** Readies the application, which the first request does otherwise. */
  $ready(): Promise<void>

  /** Closes the application, if this client sent it a request or readied it. */
  $close(): Promise<void>

  [Symbol.asyncDispose](): Promise<void>
}

// What may be replaced, by the name the handlers read it under. A target that injected nothing takes `Record<string,
// never>`: every object literal is assignable to `{}`, which would accept any name.
type Injectable<D> = [keyof D] extends [never] ? Record<string, never> : { [K in keyof D]?: D[K] | object }

/** A {@link brewer} client over a local application, plus the controls that application needs. */
export type TestClient<T> = BrewClient<T> & TestClientControls

/**
 * A typed client for an application, or for routers it mounts in an application of its own. Close it with `$close()`,
 * or bind it with `await using`.
 *
 * @example
 * ```ts
 * const client = testClient([pets, orders], { inject: { repository: fake } })
 * const res = await client.pets({ id: 1 }).get()
 * ```
 *
 * @throws ErrTestClientTarget when the target is neither an application nor at least one router.
 * @throws ErrTestClientAlreadyReady when `inject` or `bind` is given for an application that is already ready.
 */
export function testClient<T extends Requestable>(app: T, options?: AppTestClientOptions<DepsOf<T>>): TestClient<T>
export function testClient<R extends AnyRouter>(router: R, options?: TestClientOptions<DepsOf<R>>): TestClient<R>
export function testClient<const RS extends readonly AnyRouter[]>(
  routers: RS,
  options?: TestClientOptions<DepsOf<RS[number]>>,
): TestClient<RS[number]>
export function testClient(
  target: Requestable | AnyRouter | readonly AnyRouter[],
  options: TestClientOptions<Record<string, unknown>> = {},
): unknown {
  const harness = harnessFor(target, options)
  const client = brewer(harness, brewOptionsFrom(options))

  return controls(client as object, harness)
}

function harnessFor(
  target: Requestable | AnyRouter | readonly AnyRouter[],
  options: TestClientOptions<Record<string, unknown>>,
): Harness {
  const init = {
    inject: options.inject as Record<string, unknown> | undefined,
    bind: options.bind,
    container: options.container,
    configure: options.configure,
  }

  if (Array.isArray(target)) {
    if (target.length === 0) {
      throw new ErrTestClientTarget('no routers were given')
    }

    return Harness.own(target as readonly AnyRouter[], init)
  }

  if (target instanceof Router) {
    return Harness.own([target], init)
  }

  if (typeof (target as Requestable).request !== 'function') {
    throw new ErrTestClientTarget('the target is neither an application nor a router')
  }

  return Harness.borrow(target as TestApplication, init)
}

/** The options `brewer` takes: all but the harness's own and `fetch`, since the application is the transport. */
function brewOptionsFrom(
  options: TestClientOptions<Record<string, unknown>> & Pick<BrewOptions, 'fetch'>,
): BrewOptions {
  const { inject: _inject, bind: _bind, container: _container, configure: _configure, fetch: _fetch, ...brew } = options
  // A harness option added to the options and not taken off above would reach every `Request`: it fails to compile.
  const _onlyBrewOptions: [Exclude<keyof typeof brew, keyof BrewOptions>] extends [never] ? true : false = true

  return brew
}

/** Wraps the brewer client so the `$` controls answer before a segment lookup does. */
function controls(client: object, harness: Harness): unknown {
  const own: Record<string | symbol, unknown> = {
    $app: harness.app,
    $container: harness.app.container,
    $fetch: (input: Request | string | URL, init?: RequestInit) => harness.request(input, init),
    $ready: () => harness.bootstrap(),
    $close: () => harness.close(),
    [Symbol.asyncDispose]: () => harness.close(),
  }

  return new Proxy(target as object, {
    get: (_target, prop) => (prop in own ? own[prop] : Reflect.get(client, prop)),
    apply: (_target, thisArg, args: unknown[]) => Reflect.apply(client as () => unknown, thisArg, args),
  })
}

/** The proxy's target, never called, and a function so that the client can be called. */
function target(): void {
  return undefined
}
