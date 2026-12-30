import type { HTTPPlugin, HTTPSetupContext } from '../../plugin.js'
import type { BodyParserOp } from '../server/body_parser.js'
import { type HookFn, type HookName, type RequestHookName, type RequestHooks, type ServerHooks } from './lifecycle.js'

/** What one entry of a place added in a row: its hooks, and its body parser calls. */
export class HookBatch {
  /** The context the entry ran with: what its server hooks are handed. */
  readonly kit: HTTPSetupContext

  readonly request: { [K in RequestHookName]: RequestHooks[K][] } = {
    onRequest: [],
    onBeforeValidation: [],
    onBeforeHandler: [],
    onBeforeSerialization: [],
    onSend: [],
    onResponse: [],
    onError: [],
    onRequestAborted: [],
    onRequestEnd: [],
  }

  readonly wrap: ServerHooks['wrap'][] = []
  readonly onRoute: ServerHooks['onRoute'][] = []
  readonly onReady: ServerHooks['onReady'][] = []
  readonly onListen: ServerHooks['onListen'][] = []
  readonly onBeforeClose: ServerHooks['onBeforeClose'][] = []
  readonly onClose: ServerHooks['onClose'][] = []

  /** The body parser calls the entry made, in the order written. */
  readonly parsers: BodyParserOp[] = []

  constructor(kit: HTTPSetupContext) {
    this.kit = kit
  }

  /** Adds `fn` at `name`. */
  add<K extends HookName>(name: K, fn: HookFn<K>): void {
    const list = name in this.request ? this.request[name as RequestHookName] : this[name as keyof ServerHooks]
    ;(list as unknown[]).push(fn)
  }
}

/** The `onClose` hooks of `batches`, the last one added first, each bound to its batch's `kit`. */
export function closeHooks(batches: readonly HookBatch[]): (() => void | Promise<void>)[] {
  return batches.flatMap(({ kit, onClose }) => onClose.map(hook => () => hook(kit))).toReversed()
}

/**
 * What an application's and a listener's `on…` methods add to a server's `use` list, so the hook keeps its position.
 */
export function hookPlugin(name: HookName, fn: HookFn<HookName>): HTTPPlugin {
  return context => {
    context.server[name](fn as never)
  }
}
