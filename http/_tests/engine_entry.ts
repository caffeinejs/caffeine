// What the engine project hands the suites in place of `platform/adapter.testkit.ts`: `adapter()` hands back no
// adapter's own.
import { fetchAdapter, type FetchAdapter } from '../core/server/hosting.js'

export const adapter = (): FetchAdapter => fetchAdapter
