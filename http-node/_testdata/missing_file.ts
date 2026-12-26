// Run by Node.js from platform.test.ts, which needs a process whose uncaught error ends it: serves the built package with
// the Node adapter, answers with files that are not there, and prints one line with where it listens.
import { createReadStream, type ReadStream } from 'node:fs'

import { createWebApplication, Router } from '@caffeinejs/http'
import { Millisecond } from '@caffeinejs/std/duration'

import { node } from '../dist/index.js'

/** Settles once the last file is closed, which is after its failure is out. */
let closed: Promise<void> = Promise.resolve()

function missing(): ReadStream {
  const file = createReadStream(new URL('./no-such-file', import.meta.url))
  closed = new Promise(resolve => file.once('close', resolve))
  return file
}

const routes = new Router('/')
routes.get('/plain').handler(missing)
routes.get('/head').handler(missing)
routes.get('/no-content').handler(ctx => {
  ctx.status(204)
  return missing()
})
routes
  .get('/on-send')
  .onSend(() => closed)
  .handler(missing)
routes
  .get('/timed-out')
  .timeout(50 * Millisecond)
  .handler(async ctx => {
    await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }))
    return missing()
  })
routes.get('/answered').handler(ctx => {
  ctx.body('first')
  return missing()
})
routes.get('/closed').handler(async () => {
  await closed
  return 'closed'
})

const app = createWebApplication({ adapter: node() }).mount(routes)
const { address } = await app.run({ host: '127.0.0.1', port: 0 })

console.log(JSON.stringify({ origin: address.origin }))
