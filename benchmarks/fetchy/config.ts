export const port = Number.parseInt(process.env.PORT ?? '', 10) || 3100
// Bun's fetch keeps at most 64 idle connections, shared by every host. Above that, every round opens new ones, the
// fetch-based rows measure connection setup, and a run uses up the local ports.
export const concurrency = Number.parseInt(process.env.CONCURRENCY ?? '', 10) || 64
export const warmupRounds = Number.parseInt(process.env.WARMUP ?? '', 10) || 200

export const baseURL = `http://localhost:${port}`

export const benchId = 'identifier'
export const benchFilter = 'some filter parameter'
export const benchQuery = new URLSearchParams({ filter: benchFilter }).toString()
export const benchPath = `/${benchId}?${benchQuery}`

export const jsonHeaders = { 'content-type': 'application/json' } as const

export const benchBody = {
  id: 100,
  name: 'bench',
  context: 'benchmark-test',
  active: true,
} as const
