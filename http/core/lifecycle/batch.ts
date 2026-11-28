import type { HTTPPlugin, HTTPSetupContext } from '../../plugin.js'
import { type HookFn, type HookName, type RequestHookName, type RequestHooks, type ServerHooks } from './lifecycle.js'

/**
 * The hooks one entry of a place added in a row: a plugin's `register` or a `useFn` factory, or one `app.hook(...)`
 * call. Kept where they were added among the place's steps, which is the order they run in.
 */
export class HookBatch {
  /** The context the entry registered with: what its server hooks are handed. */
  readonly kit: HTTPSetupContext

  readonly request: { [K in RequestHookName]: RequestHooks[K][] } = {
    onRequest: [],
    preHandler: [],
    onSend: [],
    onResponse: [],
    onError: [],
  }

  readonly onRoute: ServerHooks['onRoute'][] = []
  readonly onReady: ServerHooks['onReady'][] = []
  readonly onClose: ServerHooks['onClose'][] = []

  constructor(kit: HTTPSetupContext) {
    this.kit = kit
  }

  /** Adds `fn` at `name`, a point the caller has checked. */
  add<K extends HookName>(name: K, fn: HookFn<K>): void {
    const list = name in this.request ? this.request[name as RequestHookName] : this[name as keyof ServerHooks]
    ;(list as unknown[]).push(fn)
  }
}

/** What `app.hook(...)` and `listener.hook(...)` add to a server's `use` list, so the hook keeps its position. */
export class HookRegistration implements HTTPPlugin {
  readonly #name: HookName
  readonly #fn: HookFn<HookName>

  constructor(name: HookName, fn: HookFn<HookName>) {
    this.#name = name
    this.#fn = fn
  }

  register(context: HTTPSetupContext): void {
    context.server.hook(this.#name, this.#fn as never)
  }
}
