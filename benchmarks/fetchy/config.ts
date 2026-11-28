import { type Duration, Second } from '@caffeinejs/std/duration'

export const port = Number.parseInt(process.env.PORT ?? '', 10) || 3100
// Bun's fetch keeps at most 64 idle connections, shared by every host. Above that, every round opens new ones, the
// fetch-based rows measure connection setup, and a run uses up the local ports.
export const concurrency = Number.parseInt(process.env.CONCURRENCY ?? '', 10) || 64
export const warmupRounds = Number.parseInt(process.env.WARMUP ?? '', 10) || 200

export const baseURL = `http://localhost:${port}`

export const benchID = 'identifier'
export const benchFilter = 'some filter parameter'
export const benchAccountID = 'acme'
export const benchLimit = 20
export const benchRequestID = 'bench-request-1'
export const authorization = 'Bearer bench-token'
// Every call gets a signal that aborts after this long; see `callWithTimeout`.
export const callTimeout: Duration = 10 * Second

export const benchQuery = new URLSearchParams({ filter: benchFilter, limit: String(benchLimit) }).toString()
export const benchItemPath = `/accounts/${benchAccountID}/items/${benchID}`
export const benchPath = `${benchItemPath}?${benchQuery}`

export const benchBody = {
  id: 100,
  name: 'bench',
  context: 'benchmark-test',
  active: true,
} as const
