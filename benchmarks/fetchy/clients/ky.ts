import ky from 'ky'

import { baseURL, benchBody, benchPath } from '../config.js'
import type { BenchClient } from './bench_client.js'

const url = `${baseURL}${benchPath}`

export const kyClient: BenchClient = {
  name: 'ky',
  request: () => ky.post(url, { json: benchBody }).json(),
}
