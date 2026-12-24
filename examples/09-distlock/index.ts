import { setTimeout } from 'node:timers/promises'

import { Millisecond, Second } from '@caffeinejs/std/duration'

import { createApp } from './app.js'

// Two replicas of the shop. They run in this one process to keep the example short, and share only what two machines
// would share: Redis and the stock table.
const replicas = { a: createApp(), b: createApp() }

/** Sends a request to one replica, as a load balancer would, and prints its answer. */
async function post(name: keyof typeof replicas, path: string): Promise<void> {
  const response = await replicas[name].request(path, { method: 'POST' })
  const answer = await response.text()
  if (!response.ok) {
    throw new Error(`${name} answered ${response.status} to POST ${path}: ${answer}`)
  }

  console.log(`  ${name}  ${answer}`)
}

async function oneReplicaRunsTheJob(): Promise<void> {
  console.log('\n1. Both replicas are told to run the hourly report. Who runs it?')
  await Promise.all([post('a', '/reports/hourly'), post('b', '/reports/hourly')])

  console.log('  -- told again at once')
  await Promise.all([post('a', '/reports/hourly'), post('b', '/reports/hourly')])

  await setTimeout(2 * Second)
  console.log('  -- told again in the next window')
  await Promise.all([post('a', '/reports/hourly'), post('b', '/reports/hourly')])
}

async function noSaleIsLost(): Promise<void> {
  console.log('\n2. Six customers buy the last six mugs at the same time, through both replicas. Is a sale lost?')
  await Promise.all([
    post('a', '/stock/mug/sales'),
    post('b', '/stock/mug/sales'),
    post('a', '/stock/mug/sales'),
    post('b', '/stock/mug/sales'),
    post('a', '/stock/mug/sales'),
    post('b', '/stock/mug/sales'),
  ])
}

async function aFrozenReplicaCannotOverwrite(): Promise<void> {
  console.log('\n3. Replica a freezes in the middle of a sale, and loses its lock. Can it overwrite the sale of b?')
  await Promise.all([
    // `a` takes the lock, freezes, and then tries to write what it read before.
    post('a', '/stock/shirt/frozen-sales'),
    // `b` comes half a second later. It waits for the lock, and gets it when the lease of `a` runs out.
    setTimeout(500 * Millisecond).then(() => post('b', '/stock/shirt/sales')),
  ])
}

try {
  await Promise.all([replicas.a.bootstrap(), replicas.b.bootstrap()])

  await oneReplicaRunsTheJob()
  await noSaleIsLost()
  await aFrozenReplicaCannotOverwrite()
} finally {
  await Promise.all([replicas.a.close(), replicas.b.close()])
}
