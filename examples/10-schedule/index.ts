import { setTimeout } from 'node:timers/promises'

import { Scheduler } from '@caffeinejs/schedule'
import { Second } from '@caffeinejs/std/duration'

import { createApp } from './app.js'

// Two replicas of the shop. They run in this one process to keep the example short, and share only what two machines
// would share: Redis.
const replicas = { a: createApp(), b: createApp() }

const time = () => new Date().toISOString().slice(11, 19)

try {
  for (const [name, app] of Object.entries(replicas)) {
    await app.bootstrap()
    app.container.get(Scheduler).events.on('run', run => {
      console.log(`  ${time()}  ${name}  ${run.name.padEnd(10)}  ${run.outcome}`)
    })
  }

  console.log(`Two replicas run the same three jobs for 12 seconds, from ${time()}`)
  await Promise.all([replicas.a.run(), replicas.b.run()])
  await setTimeout(12 * Second)

  // Closing waits for a job that is still running.
  console.log('Closing both')
} finally {
  await Promise.all([replicas.a.close(), replicas.b.close()])
}
