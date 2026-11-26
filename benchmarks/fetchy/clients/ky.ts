import ky from 'ky'

import { authorization, baseURL, benchBody, benchPath, benchRequestID } from '../config.js'
import type { BenchClient } from './bench_client.js'

const url = `${baseURL}${benchPath}`

const client = ky.create({
  hooks: {
    beforeRequest: [
      ({ request }) => {
        request.headers.set('authorization', authorization)
      },
    ],
  },
})

export const kyClient: BenchClient = {
  name: 'ky',
  request: signal => client.post(url, { json: benchBody, headers: { 'x-request-id': benchRequestID }, signal }).json(),
}
