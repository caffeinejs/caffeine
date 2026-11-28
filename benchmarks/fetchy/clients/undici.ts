import { Pool } from 'undici'

import { authorization, baseURL, benchBody, benchPath, benchRequestID } from '../config.js'
import type { BenchClient } from './bench_client.js'

const dispatcher = new Pool(baseURL).compose(
  dispatch => (options, handler) =>
    dispatch({ ...options, headers: { ...(options.headers as Record<string, string>), authorization } }, handler),
)

export const undiciClient: BenchClient = {
  name: 'undici',
  request: signal =>
    dispatcher
      .request({
        path: benchPath,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-request-id': benchRequestID },
        body: JSON.stringify(benchBody),
        signal,
      })
      .then(({ body }) => body.json()),
}
