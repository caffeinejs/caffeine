import { benchAccountID, benchBody, benchFilter, benchID, benchLimit, benchRequestID } from '../config.js'
import { postBench } from '../generated/orval/client.js'
import type { BenchClient } from './bench_client.js'

export const orvalClient: BenchClient = {
  name: 'orval',
  request: signal =>
    postBench(
      benchAccountID,
      benchID,
      benchBody,
      { filter: benchFilter, limit: benchLimit },
      { 'x-request-id': benchRequestID },
      { signal },
    ),
}
