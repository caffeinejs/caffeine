import { newClient } from '@caffeinejs/fetchy'

import { authorize, BenchAPI } from '../api.js'
import { baseURL, benchAccountID, benchBody, benchFilter, benchID, benchLimit, benchRequestID } from '../config.js'
import type { BenchClient } from './bench_client.js'

const api = newClient().baseURL(baseURL).addInterceptor(authorize).build().create(BenchAPI)

export const fetchyClient: BenchClient = {
  name: 'fetchy',
  request: signal => api.post(benchAccountID, benchID, benchFilter, benchLimit, benchRequestID, benchBody, signal),
}

export const fetchyMethodClient: BenchClient = {
  name: 'fetchy (method)',
  request: signal =>
    api.postMethod(benchAccountID, benchID, benchFilter, benchLimit, benchRequestID, benchBody, signal),
}
