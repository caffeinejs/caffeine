import got from 'got'

import { authorization, baseURL, benchBody, benchPath, benchRequestID } from '../config.js'
import type { BenchClient } from './bench_client.js'

const url = `${baseURL}${benchPath}`

const client = got.extend({
  retry: { limit: 0 },
  hooks: {
    beforeRequest: [
      options => {
        options.headers.authorization = authorization
      },
    ],
  },
})

export const gotClient: BenchClient = {
  name: 'got',
  request: signal => client.post(url, { json: benchBody, headers: { 'x-request-id': benchRequestID }, signal }).json(),
}
