import { buildApp } from './app.js'
import { builtFrontEnd } from './front_end/built.js'

// Vite is imported for development only: `npm start` never loads it.
const frontEnd =
  process.env.NODE_ENV === 'production'
    ? await builtFrontEnd()
    : await import('./front_end/dev.js').then(({ devFrontEnd }) => devFrontEnd())

const app = buildApp(frontEnd)

// No signal handling here: the application stops gracefully on SIGTERM and SIGINT by itself.
const { address } = await app.run()
await frontEnd.start()

app.log.info(`Coffee shop on ${address.origin}`)
