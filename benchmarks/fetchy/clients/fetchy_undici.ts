import { newClient } from '@caffeinejs/fetchy'
import { UndiciTransportFactory } from '@caffeinejs/fetchy-undici'

import { authorize, BenchAPI } from '../api.js'
import { baseURL, benchAccountID, benchBody, benchFilter, benchID, benchLimit, benchRequestID } from '../config.js'
import type { BenchClient } from './bench_client.js'

const api = newClient()
  .baseURL(baseURL)
  .transportFactory(new UndiciTransportFactory())
  .addInterceptor(authorize)
  .build()
  .create(BenchAPI)

export const fetchyUndiciClient: BenchClient = {
  name: 'fetchy (undici)',
  request: signal => api.post(benchAccountID, benchID, benchFilter, benchLimit, benchRequestID, benchBody, signal),
}
