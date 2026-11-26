import { axiosClient } from './axios.js'
import type { BenchClient } from './bench_client.js'
import { fetchClient } from './fetch.js'
import { fetchyClient, fetchyMethodClient } from './fetchy.js'
import { gotClient } from './got.js'
import { heyapiClient } from './heyapi.js'
import { kyClient } from './ky.js'
import { ofetchClient } from './ofetch.js'
import { orvalClient } from './orval.js'

// Bun replaces the `undici` package with a built-in module of its own: a client built on it would not measure undici,
// and fetchy-undici's transport cannot be built over it. Their modules load on Node only.
const undiciClients: BenchClient[] =
  typeof process.versions.bun === 'string'
    ? []
    : [(await import('./undici.js')).undiciClient, (await import('./fetchy_undici.js')).fetchyUndiciClient]

/**
 * Every client benchmarked by `bench.ts`, on Node and on Bun; the undici clients run on Node only. To add another
 * library: implement a new `BenchClient` in this directory and add it here — nothing else needs to change.
 */
export const clients: BenchClient[] = [
  fetchyClient,
  fetchyMethodClient,
  fetchClient,
  axiosClient,
  gotClient,
  kyClient,
  ofetchClient,
  ...undiciClients,
  heyapiClient,
  orvalClient,
]
