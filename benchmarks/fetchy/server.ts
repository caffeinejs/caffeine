import { createServer, type IncomingMessage } from 'node:http'

import { authorization, benchBody, benchFilter, benchItemPath, benchLimit, benchRequestID, port } from './config.js'

const payload = Buffer.from(JSON.stringify(benchBody))
const limitParam = String(benchLimit)

// Why the request is not the benchmark call, or `undefined` when it is. Every client must send the same call, so a
// client that drops a header or a parameter cannot look faster for it.
function refusal(req: IncomingMessage): string | undefined {
  if (req.method !== 'POST') {
    return `method "${req.method}" is not "POST"`
  }

  const [path, query = ''] = (req.url ?? '').split('?', 2)

  if (path !== benchItemPath) {
    return `path "${path}" is not "${benchItemPath}"`
  }

  // Decoding takes both `+` and `%20` for a space: libraries differ, and both are valid.
  const params = new URLSearchParams(query)
  const filter = params.get('filter')
  const limit = params.get('limit')

  if (filter !== benchFilter) {
    return `query "filter" is "${filter}", not "${benchFilter}"`
  }

  if (limit !== limitParam) {
    return `query "limit" is "${limit}", not "${limitParam}"`
  }

  const requestID = req.headers['x-request-id']

  if (requestID !== benchRequestID) {
    return `header "x-request-id" is "${requestID}", not "${benchRequestID}"`
  }

  if (req.headers.authorization !== authorization) {
    return 'header "authorization" is missing or wrong'
  }

  return undefined
}

const srv = createServer((req, res) => {
  const reason = refusal(req)

  if (reason !== undefined) {
    console.error(`Cannot accept "${req.method} ${req.url}": ${reason}`)
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: reason }))
    return
  }

  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(payload)
})
// Node's 5s default races pooled clients (e.g. fetchy-undici's Pool) reusing a keep-alive
// socket right as the server closes it, stalling that request for ~5s. Raise it well above
// any client-side keep-alive timeout, matching standard Node production server guidance.
srv.keepAliveTimeout = 30000

// The benchmark that spawned this server holds the other end of stdin. Once that process ends, by a signal or a crash
// as well as normally, stdin closes and the server exits with it.
process.stdin.once('end', () => process.exit(0)).resume()
srv
  .listen(port)
  .on('listening', () => {
    console.error(`Benchmark server listening on http://localhost:${port}`)
  })
  .on('error', err => {
    console.error(err)
    process.exit(1)
  })
