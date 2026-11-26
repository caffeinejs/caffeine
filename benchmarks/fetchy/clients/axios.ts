import axios from 'axios'

import { authorization, baseURL, benchBody, benchPath, benchRequestID } from '../config.js'
import type { BenchClient } from './bench_client.js'

const url = `${baseURL}${benchPath}`

const client = axios.create()
client.interceptors.request.use(config => {
  config.headers.set('authorization', authorization)
  return config
})

export const axiosClient: BenchClient = {
  name: 'axios',
  request: signal =>
    client
      .post(url, benchBody, { headers: { 'content-type': 'application/json', 'x-request-id': benchRequestID }, signal })
      .then(response => response.data),
}
