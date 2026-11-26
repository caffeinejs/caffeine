import { ofetch } from 'ofetch'

import { baseURL, benchBody, benchPath } from '../config.js'
import type { BenchClient } from './bench_client.js'

const url = `${baseURL}${benchPath}`

export const ofetchClient: BenchClient = {
  name: 'ofetch',
  request: () => ofetch(url, { method: 'POST', body: benchBody }),
}
