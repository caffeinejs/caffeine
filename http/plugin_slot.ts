import { isValidKey, Scopes, type Binding, type ContextKey, type Ctor, type InjectionToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from './context.js'
import { ErrConfiguration } from './core/error/common.js'
import { HookBatch } from './core/lifecycle/batch.js'
import type { HookFn, HookName } from './core/lifecycle/lifecycle.js'
import type { RouteMatcherFactory } from './core/matcher/matcher.js'
import {
  isMiddlewareClass,
  isMiddlewareInstance,
  isPluginInstance,
  kMiddlewareHook,
  parseUse,
  type Middleware,
  type MiddlewareFn,
  type MiddlewareOptions,
} from './core/middleware/middleware.js'
import { useEntry, type UseEntry } from './core/middleware/use_list.js'
import type { AnyRouter } from './core/routing/programmatic/programmatic.js'
import { configurationError, kindOf } from './core/server/error.js'
import type { LevelStep } from './core/server/hooks.js'
import type { HTTPPlugin, HTTPSetupContext, ScopedServer } from './plugin.js'
import type { ServerAddress } from './server.js'

type Operation = 'mount' | 'use' | 'useFn' | HookName

/** How many `context.server.use(...)` or `context.server.useFn(...)` calls one entry may be nested in. */
const MAX_NESTING = 16

/** The server a slot belongs to, as its owner knows it once the server's settings have resolved. */
export interface SlotIdentity {
  readonly name: string | undefined
  readonly basePath: string
  readonly matcher: RouteMatcherFactory
  /** Reads where the server listens, each time it is asked. */
  readonly address: () => ServerAddress | undefined
  readonly contextKey: ContextKey<IContext>
}

/**
 * `context.server` for one place: a server, one place a router is mounted at, or one controller. What is mounted is
 * recorded in {@link mounted} for whoever owns the slot to serve; what is used is resolved by {@link resolve} in the
 * order written. Every operation is refused unless {@link resolve} is running, so a context kept past its slot is
 * refused whether the slot finished or failed; the identity stays readable.
 */
export class PluginSlot implements ScopedServer<any> {
  /** What was mounted while the slot was open, in call order. */
  readonly mounted: AnyRouter[] = []

  readonly #prefix: string
  readonly #nested: boolean
  #open = false
  /** What the entry running now has added through `context.server`. */
  #running: EntryRun | undefined
  #identity: SlotIdentity | undefined

  /**
   * @param prefix - Where the slot's routes start: `''` for a server's, a router's or controller's full path.
   * @param parent - The slot this one is nested in.
   */
  constructor(prefix = '', parent?: PluginSlot) {
    this.#prefix = prefix
    this.#nested = parent !== undefined
  }

  get name(): string | undefined {
    return this.#server().name
  }

  get basePath(): string {
    return this.#server().basePath
  }

  get prefix(): string {
    return this.#prefix
  }

  get matcher(): RouteMatcherFactory {
    return this.#server().matcher
  }

  get address(): ServerAddress | undefined {
    return this.#server().address()
  }

  get contextKey(): ContextKey<IContext> {
    return this.#server().contextKey
  }

  /** Whether the slot is a router's or a controller's, nested in its server's. */
  get nested(): boolean {
    return this.#nested
  }

  /** The server this slot belongs to. Called once, before the slot opens. */
  forServer(identity: SlotIdentity): void {
    this.#identity = identity
  }

  #server(): SlotIdentity {
    if (this.#identity === undefined) {
      throw new ErrConfiguration(
        errMessage('Cannot read the server of a plugin slot: the slot belongs to no server yet')
          .solutions('Read it from a plugin\'s "register" or from a "useFn" factory')
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    return this.#identity
  }

  /** Runs `work` with the slot open, and closes it on every way out. */
  async #during<R>(work: () => Promise<R>): Promise<R> {
    this.#open = true

    try {
      return await work()
    } finally {
      this.#open = false
    }
  }

  /**
   * Resolves a place's entries in the order written with the slot open, each with its own `context.server`, and
   * returns what the place runs, in that order. `keep` gets each batch in the order the place runs it, the batches of
   * an entry that fails partway included, so their `onClose` runs in that order.
   *
   * @throws ErrConfiguration for an entry that cannot be used, naming `where`.
   */
  async resolve(
    entries: readonly UseEntry[],
    context: HTTPSetupContext,
    where: string,
    keep: (batch: HookBatch) => void,
  ): Promise<LevelStep[]> {
    return this.#during(async () => {
      const steps: LevelStep[] = []
      for (const entry of entries) {
        steps.push(...(await this.#entry(entry, context, where, keep, 0)))
      }
      return steps
    })
  }

  // One entry: its start-up part with its own server, then what that added, then its own middleware part.
  async #entry(
    entry: UseEntry,
    context: HTTPSetupContext,
    where: string,
    keep: (batch: HookBatch) => void,
    depth: number,
  ): Promise<LevelStep[]> {
    if (depth > MAX_NESTING) {
      throw configurationError(
        `Cannot use a plugin ${where}: plugins used through "context.server.use(...)" or "context.server.useFn(...)" are nested more than ${MAX_NESTING} deep`,
        'Remove the "context.server.use(...)" or "context.server.useFn(...)" call through which a plugin uses itself, directly or through another',
        'Use the plugins one after another from one plugin\'s "register" rather than each from the one before',
      )
    }

    // This entry's own server: open while its start-up part runs, refused once it returns, whatever the slot.
    const server = new EntryServer(this)
    const own: HTTPSetupContext = { ...context, server }
    const run = new EntryRun(own)
    this.#running = run

    const steps: LevelStep[] = []
    let next = 0
    try {
      let part: Part | undefined
      try {
        part = await resolveTarget(entry, own, where)
      } finally {
        this.#running = undefined
        server.close()
      }

      for (; next < run.segments.length; next++) {
        const item = run.segments[next]!
        if (item instanceof HookBatch) {
          keep(item)
          steps.push(item)
        } else {
          steps.push(...(await this.#entry(item, context, where, keep, depth + 1)))
        }
      }

      if (part !== undefined) {
        steps.push({
          path: entry.path,
          hook: entry.hook ?? (part.hint === undefined ? undefined : String(part.hint)),
          handle: part.handle,
        })
      } else if (entry.path !== undefined) {
        throw configurationError(
          `Cannot apply the path ${JSON.stringify(entry.path)} ${where}: a path applies to a middleware, and what was registered has none of its own`,
          ...PATH_SOLUTIONS,
        )
      } else if (entry.hook !== undefined) {
        throw configurationError(
          `Cannot apply the hook point "${entry.hook}" ${where}: a hook point applies to a middleware, and what was registered has none of its own`,
          'Leave "{ hook }" out: a plugin adds its hooks with the methods named after their points, such as "context.server.onRequest(...)"',
        )
      }
    } catch (err) {
      // What this entry added and never placed: its own batches when its start-up part failed, those after a nested
      // entry that failed, which kept its own.
      for (const item of run.segments.slice(next)) {
        if (item instanceof HookBatch) {
          keep(item)
        }
      }
      throw err
    }

    return steps
  }

  onRequest(fn: HookFn<'onRequest', any>): this {
    return this.#hook('onRequest', fn)
  }

  onBeforeHandler(fn: HookFn<'onBeforeHandler', any>): this {
    return this.#hook('onBeforeHandler', fn)
  }

  onSend(fn: HookFn<'onSend', any>): this {
    return this.#hook('onSend', fn)
  }

  onResponse(fn: HookFn<'onResponse', any>): this {
    return this.#hook('onResponse', fn)
  }

  onError(fn: HookFn<'onError', any>): this {
    return this.#hook('onError', fn)
  }

  onRequestAborted(fn: HookFn<'onRequestAborted', any>): this {
    return this.#hook('onRequestAborted', fn)
  }

  onRequestEnd(fn: HookFn<'onRequestEnd', any>): this {
    return this.#hook('onRequestEnd', fn)
  }

  onRoute(fn: HookFn<'onRoute', any>): this {
    return this.#hook('onRoute', fn)
  }

  onReady(fn: HookFn<'onReady', any>): this {
    return this.#hook('onReady', fn)
  }

  onClose(fn: HookFn<'onClose', any>): this {
    return this.#hook('onClose', fn)
  }

  mount(...routers: AnyRouter[]): this {
    assertOpen(this.#open, 'mount')
    this.mounted.push(...routers)
    return this
  }

  use(...args: unknown[]): this {
    return this.#use('use', args, false)
  }

  useFn(...args: unknown[]): this {
    return this.#use('useFn', args, true)
  }

  #use(operation: Operation, args: unknown[], factory: boolean): this {
    assertOpen(this.#open, operation)
    if (this.#running === undefined) {
      throw slotClosed(operation)
    }

    const parsed = parseUse(args[0], args[1], args[2] as MiddlewareOptions | undefined)
    this.#running.use(useEntry(parsed.path, parsed.target, parsed.hook, factory))
    return this
  }

  #hook(name: HookName, fn: HookFn<HookName, any>): this {
    // Set only while an entry of an open slot runs.
    if (this.#running === undefined) {
      throw slotClosed(name)
    }

    this.#running.hook(name, fn as HookFn<HookName>)
    return this
  }
}

/**
 * Whether `server`, a plugin's `context.server`, is a server's own scope rather than a router's or a controller's: a
 * request no route matches runs that scope's hooks alone.
 */
export function isServerScope(server: ScopedServer<any>): boolean {
  const slot = server instanceof PluginSlot ? server : EntryServer.slotOf(server)
  return slot !== undefined && !slot.nested
}

/** One entry's `context.server`: its slot's, open only while that entry's start-up part runs. */
class EntryServer implements ScopedServer<any> {
  readonly #slot: PluginSlot
  #open = true

  constructor(slot: PluginSlot) {
    this.#slot = slot
  }

  static slotOf(server: ScopedServer<any>): PluginSlot | undefined {
    return server instanceof EntryServer ? server.#slot : undefined
  }

  get name(): string | undefined {
    return this.#slot.name
  }

  get basePath(): string {
    return this.#slot.basePath
  }

  get prefix(): string {
    return this.#slot.prefix
  }

  get matcher(): RouteMatcherFactory {
    return this.#slot.matcher
  }

  get address(): ServerAddress | undefined {
    return this.#slot.address
  }

  get contextKey(): ContextKey<IContext> {
    return this.#slot.contextKey
  }

  close(): void {
    this.#open = false
  }

  onRequest(fn: HookFn<'onRequest', any>): this {
    return this.#hook('onRequest', fn)
  }

  onBeforeHandler(fn: HookFn<'onBeforeHandler', any>): this {
    return this.#hook('onBeforeHandler', fn)
  }

  onSend(fn: HookFn<'onSend', any>): this {
    return this.#hook('onSend', fn)
  }

  onResponse(fn: HookFn<'onResponse', any>): this {
    return this.#hook('onResponse', fn)
  }

  onError(fn: HookFn<'onError', any>): this {
    return this.#hook('onError', fn)
  }

  onRequestAborted(fn: HookFn<'onRequestAborted', any>): this {
    return this.#hook('onRequestAborted', fn)
  }

  onRequestEnd(fn: HookFn<'onRequestEnd', any>): this {
    return this.#hook('onRequestEnd', fn)
  }

  onRoute(fn: HookFn<'onRoute', any>): this {
    return this.#hook('onRoute', fn)
  }

  onReady(fn: HookFn<'onReady', any>): this {
    return this.#hook('onReady', fn)
  }

  onClose(fn: HookFn<'onClose', any>): this {
    return this.#hook('onClose', fn)
  }

  mount(...routers: AnyRouter[]): this {
    assertOpen(this.#open, 'mount')
    this.#slot.mount(...routers)
    return this
  }

  use(...args: unknown[]): this {
    assertOpen(this.#open, 'use')
    this.#slot.use(...args)
    return this
  }

  useFn(...args: unknown[]): this {
    assertOpen(this.#open, 'useFn')
    this.#slot.useFn(...args)
    return this
  }

  #hook(name: HookName, fn: HookFn<HookName, any>): this {
    assertOpen(this.#open, name)
    this.#slot[name](fn as never)
    return this
  }
}

function slotClosed(operation: Operation): ErrConfiguration {
  const message = errMessage(
    `Cannot call "server.${operation}" here: a plugin's server operations are open only while it registers`,
  ).solutions('Call it from a plugin\'s "register" or from a "useFn" factory, on a server, a router or a controller')

  return new ErrConfiguration(message.reference('@caffeinejs/http', ErrConfiguration).build())
}

function assertOpen(open: boolean, operation: Operation): void {
  if (!open) {
    throw slotClosed(operation)
  }
}

const PATH_SOLUTIONS = [
  'Use a plugin on a router mounted at that path: "router.use(...)"',
  'Leave the path and the hook out: a plugin covers the place it is used at',
]

/** What one running entry has added through `context.server`, in call order. */
class EntryRun {
  readonly segments: (HookBatch | UseEntry)[] = []
  readonly #context: HTTPSetupContext
  #batch: HookBatch | undefined

  constructor(context: HTTPSetupContext) {
    this.#context = context
  }

  /** Adds to the current batch, starting one when there is none. */
  hook<K extends HookName>(name: K, fn: HookFn<K>): void {
    if (this.#batch === undefined) {
      this.#batch = new HookBatch(this.#context)
      this.segments.push(this.#batch)
    }

    this.#batch.add(name, fn)
  }

  /** Records a nested `use` and ends the current batch, so a later hook starts a new one after it. */
  use(entry: UseEntry): void {
    this.segments.push(entry)
    this.#batch = undefined
  }
}

/** An entry's middleware part: what it runs per request, and the hook point it asks for. */
type Part = { readonly handle: MiddlewareFn; readonly hint: unknown }

/** Runs the start-up part of one entry and returns its middleware part, or `undefined` when it has none. */
async function resolveTarget(entry: UseEntry, context: HTTPSetupContext, where: string): Promise<Part | undefined> {
  const target = entry.target

  if (entry.factory) {
    const produced: unknown = await (target as (context: HTTPSetupContext) => unknown)(context)

    if (produced === undefined) {
      return undefined
    }
    if (isMiddlewareFunction(produced)) {
      return { handle: produced, hint: hintOn(target as object) }
    }
    if (typeof produced === 'object' && produced !== null) {
      return runObject(produced, context, hintOn(target as object), 'what the useFn factory returned', where)
    }

    throw configurationError(
      `Cannot use what the useFn factory returned ${where}: it returned ${kindOf(produced)}, not a middleware, a plugin or nothing`,
      'Return a (ctx, next) function, an object with "handle" or "register", or nothing',
    )
  }

  if (isMiddlewareFunction(target)) {
    return { handle: target, hint: hintOn(target) }
  }

  if (typeof target === 'object' && target !== null) {
    if (isPluginInstance(target) || isMiddlewareInstance(target)) {
      return runObject(target, context, hintOn(target.constructor), 'an object', where)
    }
    if (!isValidKey(target)) {
      throw neither('an object', where)
    }
  }

  const container = context.container
  const key = target as InjectionToken<object>
  const label = typeof key === 'function' ? `class "${key.name}"` : `key "${String(key)}"`
  // Typed as always found, though it is `undefined` for a key nothing is bound to.
  const binding = container.getBinding(key) as Binding | undefined
  // The class the container builds: the bound one, or the key itself when nothing is bound to it.
  const cls = binding?.type ?? (typeof key === 'function' ? key : undefined)
  const scope = binding?.scopeID

  const plugin = isPluginClass(cls)
  if (plugin && scope === Scopes.REQUEST) {
    throw configurationError(
      `Cannot run "register" of ${label} ${where}: it is bound per request, and a plugin registers once at start-up`,
      'Bind it as a singleton or transient to run "register" at start-up',
      'Keep the request-scoped class a middleware and move its start-up work to a plugin of its own',
    )
  }

  // Built at start-up and read by its instance: a plugin class, and a singleton, which is built once whatever its class
  // or factory, so a `register` written as a field runs. So is a class with no `handle` method on its prototype that is
  // not bound per request or per use.
  const fields =
    typeof cls === 'function' && scope !== Scopes.REQUEST && scope !== Scopes.TRANSIENT && !isMiddlewareClass(cls)
  const eager = plugin || scope === Scopes.SINGLETON || fields
  if (!eager && container.hasScopeInGraph(key, Scopes.REQUEST)) {
    const provider = container.wrap<Middleware>(key as InjectionToken<Middleware>)
    return {
      handle: (ctx, next) => provider.get().handle(ctx, next),
      hint: typeof key === 'function' ? hintOn(key) : undefined,
    }
  }

  const instance = container.get<object>(key)
  return runObject(instance, context, hintOn(instance.constructor), label, where)
}

/** Runs `register` when the object has one, then returns its `handle` as the middleware part when it has one. */
async function runObject(
  object: object,
  context: HTTPSetupContext,
  hint: unknown,
  label: string,
  where: string,
): Promise<Part | undefined> {
  const plugin = isPluginInstance(object)

  if (!plugin && !isMiddlewareInstance(object)) {
    throw neither(label, where)
  }
  if (plugin) {
    await (object as HTTPPlugin).register(context)
  }
  // Read once `register` has run, which may set it, and kept: a later `register` of the same object at another place
  // sets that place's own.
  const handle = (object as Partial<Middleware>).handle
  if (typeof handle === 'function') {
    return { handle: (ctx, next) => handle.call(object, ctx, next), hint }
  }

  return undefined
}

function neither(label: string, where: string): ErrConfiguration {
  return configurationError(
    `Cannot use ${label} ${where}: it has neither "handle" nor "register"`,
    'Give it a "handle(ctx, next)" method to handle requests, or a "register(context)" method to set the server up',
  )
}

function hintOn(holder: unknown): unknown {
  return (holder as { [kMiddlewareHook]?: unknown } | null | undefined)?.[kMiddlewareHook]
}

/**
 * Whether `ref` is a `(ctx, next)` function rather than a class to resolve: no `handle` or `register` method on its
 * prototype, and not written with `class`, whose instance may carry them as fields.
 */
function isMiddlewareFunction(ref: unknown): ref is MiddlewareFn {
  return (
    typeof ref === 'function' &&
    !isMiddlewareClass(ref) &&
    !isPluginClass(ref) &&
    !/^class\b/.test(Function.prototype.toString.call(ref))
  )
}

/** Whether `ref` is a plugin class: its prototype has a `register` method. */
function isPluginClass(ref: unknown): ref is Ctor<HTTPPlugin> {
  return (
    typeof ref === 'function' &&
    typeof (ref as { prototype?: { register?: unknown } }).prototype?.register === 'function'
  )
}
