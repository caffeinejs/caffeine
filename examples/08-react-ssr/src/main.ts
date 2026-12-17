import { buildApp } from './app.js'

const app = buildApp()

// No signal handling here: the application stops gracefully on SIGTERM and SIGINT by itself.
const { address } = await app.run()

app.log.info(`Coffee shop on ${address.origin}`)
