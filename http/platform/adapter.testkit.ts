import type { NodeAdapter as BuiltNodeAdapter } from '@caffeinejs/http-node'

import type { ServerAdapter } from '../core/server/hosting.js'
import { RUNTIME, type Runtime } from './runtime.testkit.js'

type Built = NonNullable<BuiltNodeAdapter['__types']>

// Typed against this package's source: @caffeinejs/http-node's declarations name dist's kHosting.
export type NodeAdapter = ServerAdapter<Built['settings'], Built['instance'], Built['listen']>

// Each runtime's adapter, imported only on that runtime.
const adapters: Record<Runtime, () => Promise<() => unknown>> = {
  node: async () => (await import('@caffeinejs/http-node')).node,
  bun: async () => (await import('@caffeinejs/http-bun')).bun,
}

/** The server adapter of the runtime running this suite, typed as Node's. */
export const adapter = (await adapters[RUNTIME]()) as () => NodeAdapter
