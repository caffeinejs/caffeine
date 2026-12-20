import type { ContextKey, NamedToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from './context.js'
import { ErrConfiguration } from './core/error/common.js'
import { HookBatch } from './core/lifecycle/batch.js'
import { HookAdder, kAddHook, type HookFn, type HookName } from './core/lifecycle/lifecycle.js'
import type { RouteMatcherFactory } from './core/matcher/matcher.js'
import type { AnyRouter } from './core/routing/programmatic/programmatic.js'
import type { BodyMode } from './core/routing/spec.js'
import type {
  BodyOf,
  BodyParserOp,
  BodyParserArgs,
  BodyParserSource,
  BodyParserType,
} from './core/server/body_parser.js'
import { configurationError } from './core/server/error.js'
import type { HTTPPlugin, HTTPSetupContext, ScopedServer } from './plugin.js'
import type { ServerAddress } from './server.js'

type Operation = 'mount' | 'use' | 'bodyParser' | 'removeBodyParser' | 'removeAllBodyParsers' | HookName

/** How many `context.server.use(...)` calls one entry may be nested in. */
const MAX_NESTING = 16

/**
 * What `use(...)` takes, as the engine stores it: a plugin, or a container key bound to one. Each `use` takes
 * `HTTPPlugin<C>` for its own configuration `C`, which one stored type holds only as `any`.
 */
export type PluginTarget = HTTPPlugin<any> | NamedToken<HTTPPlugin<any>>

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
export class PluginSlot extends HookAdder<any> implements ScopedServer<any> {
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
    super()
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
          .solutions('Read it from a plugin')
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
   * Runs a place's entries in the order written with the slot open, each with its own `context.server`. `keep` gets
   * each batch in the order the place runs it, the batches of an entry that fails partway included, so their `onClose`
   * runs in that order.
   *
   * @throws ErrConfiguration for plugins nested too deep, naming `where`.
   */
  async resolve(
    entries: readonly PluginTarget[],
    context: HTTPSetupContext,
    where: string,
    keep: (batch: HookBatch) => void,
  ): Promise<void> {
    await this.#during(async () => {
      for (const entry of entries) {
        await this.#entry(entry, context, where, keep, 0)
      }
    })
  }

  // One entry: the plugin with its own server, then what it added, in the order it added it.
  async #entry(
    target: PluginTarget,
    context: HTTPSetupContext,
    where: string,
    keep: (batch: HookBatch) => void,
    depth: number,
  ): Promise<void> {
    if (depth > MAX_NESTING) {
      throw configurationError(
        `Cannot use a plugin ${where}: plugins used through "context.server.use(...)" are nested more than ${MAX_NESTING} deep`,
        'Remove the "context.server.use(...)" call through which a plugin uses itself, directly or through another',
        'Use the plugins one after another from one plugin rather than each from the one before',
      )
    }

    // This entry's own server: open while the plugin runs, refused once it returns, whatever the slot.
    const server = new EntryServer(this)
    const own: HTTPSetupContext = { ...context, server }
    const run = new EntryRun(own)
    this.#running = run

    let next = 0
    try {
      try {
        const plugin = typeof target === 'function' ? target : context.container.get(target)
        await plugin(own)
      } finally {
        this.#running = undefined
        server.close()
      }

      for (; next < run.segments.length; next++) {
        const item = run.segments[next]!
        if (item instanceof HookBatch) {
          keep(item)
        } else {
          await this.#entry(item, context, where, keep, depth + 1)
        }
      }
    } catch (err) {
      // What this entry added and never placed: its own batches when the plugin failed, those after a nested entry
      // that failed, which kept its own.
      for (const item of run.segments.slice(next)) {
        if (item instanceof HookBatch) {
          keep(item)
        }
      }
      throw err
    }
  }

  mount(...routers: AnyRouter[]): this {
    assertOpen(this.#open, 'mount')
    this.mounted.push(...routers)
    return this
  }

  use(plugin: PluginTarget): this {
    assertOpen(this.#open, 'use')
    if (this.#running === undefined) {
      throw slotClosed('use')
    }

    this.#running.use(plugin)
    return this
  }

  bodyParser<M extends BodyMode = 'buffer'>(
    type: BodyParserType,
    parser: BodyParserSource<BodyOf<M>>,
    ...[options]: BodyParserArgs<M>
  ): this {
    return this.#parser('bodyParser', { kind: 'add', type, parser, body: options?.body ?? 'buffer' })
  }

  removeBodyParser(type: BodyParserType): this {
    return this.#parser('removeBodyParser', { kind: 'remove', type })
  }

  removeAllBodyParsers(): this {
    return this.#parser('removeAllBodyParsers', { kind: 'removeAll' })
  }

  #parser(operation: Operation, op: BodyParserOp): this {
    // Set only while an entry of an open slot runs.
    if (this.#running === undefined) {
      throw slotClosed(operation)
    }

    this.#running.parser(op)
    return this
  }

  protected override [kAddHook](name: HookName, fn: HookFn<HookName, any>): void {
    // Set only while an entry of an open slot runs.
    if (this.#running === undefined) {
      throw slotClosed(name)
    }

    this.#running.hook(name, fn as HookFn<HookName>)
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
class EntryServer extends HookAdder<any> implements ScopedServer<any> {
  readonly #slot: PluginSlot
  #open = true

  constructor(slot: PluginSlot) {
    super()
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

  mount(...routers: AnyRouter[]): this {
    assertOpen(this.#open, 'mount')
    this.#slot.mount(...routers)
    return this
  }

  use(plugin: PluginTarget): this {
    assertOpen(this.#open, 'use')
    this.#slot.use(plugin)
    return this
  }

  bodyParser<M extends BodyMode = 'buffer'>(
    type: BodyParserType,
    parser: BodyParserSource<BodyOf<M>>,
    ...options: BodyParserArgs<M>
  ): this {
    assertOpen(this.#open, 'bodyParser')
    this.#slot.bodyParser<M>(type, parser, ...options)
    return this
  }

  removeBodyParser(type: BodyParserType): this {
    assertOpen(this.#open, 'removeBodyParser')
    this.#slot.removeBodyParser(type)
    return this
  }

  removeAllBodyParsers(): this {
    assertOpen(this.#open, 'removeAllBodyParsers')
    this.#slot.removeAllBodyParsers()
    return this
  }

  protected override [kAddHook](name: HookName, fn: HookFn<HookName, any>): void {
    assertOpen(this.#open, name)
    this.#slot[name](fn as never)
  }
}

function slotClosed(operation: Operation): ErrConfiguration {
  const message = errMessage(
    `Cannot call "server.${operation}" here: a plugin's server operations are open only while it runs`,
  ).solutions('Call it from a plugin, on a server, a router or a controller')

  return new ErrConfiguration(message.reference('@caffeinejs/http', ErrConfiguration).build())
}

function assertOpen(open: boolean, operation: Operation): void {
  if (!open) {
    throw slotClosed(operation)
  }
}

/** What one running entry has added through `context.server`, in call order. */
class EntryRun {
  readonly segments: (HookBatch | PluginTarget)[] = []
  readonly #context: HTTPSetupContext
  #batch: HookBatch | undefined

  constructor(context: HTTPSetupContext) {
    this.#context = context
  }

  /** Adds to the current batch, starting one when there is none. */
  hook<K extends HookName>(name: K, fn: HookFn<K>): void {
    this.#current().add(name, fn)
  }

  /** Adds a body parser call to the current batch, starting one when there is none. */
  parser(op: BodyParserOp): void {
    this.#current().parsers.push(op)
  }

  /** Records a nested `use` and ends the current batch, so a later hook starts a new one after it. */
  use(target: PluginTarget): void {
    this.segments.push(target)
    this.#batch = undefined
  }

  // The current batch, started and placed among the segments when there is none.
  #current(): HookBatch {
    if (this.#batch === undefined) {
      this.#batch = new HookBatch(this.#context)
      this.segments.push(this.#batch)
    }
    return this.#batch
  }
}
