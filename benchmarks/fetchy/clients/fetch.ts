import { authorization, baseURL, benchBody, benchPath, benchRequestID } from '../config.js'
import type { BenchClient } from './bench_client.js'

const url = `${baseURL}${benchPath}`

// fetch has no request hooks: a wrapper that sets the header is the usual stand-in for one.
const authorizedFetch = (
  input: string,
  init: Omit<RequestInit, 'headers'> & { headers: Record<string, string> },
): Promise<Response> => fetch(input, { ...init, headers: { ...init.headers, authorization } })

export const fetchClient: BenchClient = {
  name: 'fetch',
  request: signal =>
    authorizedFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': benchRequestID },
      body: JSON.stringify(benchBody),
      signal,
    }).then(response => response.json()),
}
