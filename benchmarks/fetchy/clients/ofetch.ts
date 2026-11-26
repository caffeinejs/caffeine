import { ofetch } from 'ofetch'

import { authorization, baseURL, benchBody, benchPath, benchRequestID } from '../config.js'
import type { BenchClient } from './bench_client.js'

const url = `${baseURL}${benchPath}`

const client = ofetch.create({
  onRequest({ options }) {
    options.headers.set('authorization', authorization)
  },
})

export const ofetchClient: BenchClient = {
  name: 'ofetch',
  request: signal =>
    client(url, { method: 'POST', body: benchBody, headers: { 'x-request-id': benchRequestID }, signal }),
}
