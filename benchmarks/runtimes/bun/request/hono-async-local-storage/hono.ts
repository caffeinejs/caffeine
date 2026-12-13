import { app } from '../../../../request/hono-async-local-storage/app.js'

const PORT = parseInt(process.env.PORT ?? '3037', 10)

Bun.serve({ fetch: app.fetch, port: PORT, hostname: '0.0.0.0' })
