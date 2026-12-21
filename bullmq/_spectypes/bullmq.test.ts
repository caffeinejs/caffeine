import { createApplication, newConfiguration } from '@caffeinejs/application'
import { ErrConfigValidation } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it, onTestFinished } from 'vitest'

import { fakeBullMQ } from '../bullmq.testkit.js'
import { job, queue } from '../contract.js'
import { BullMQ } from '../feature.js'
import { IQueue } from '../tokens.js'
import { BullMQConfigSchema } from './index.js'

const Emails = queue('emails', { welcome: job() })

const appConfigSchema = $t.Object({ app: $t.Object({ bullmq: BullMQConfigSchema }, { default: {} }) }, { default: {} })

type AppConfig = InferSchema<typeof appConfigSchema>

// Runs an application whose configuration tree carries the given BullMQ block, on fake BullMQ classes.
async function run(tree: Record<string, unknown>) {
  const conf = newConfiguration(appConfigSchema)
    .source(new InlineConfigSource({ app: { bullmq: tree } }))
    .build().config
  const bull = fakeBullMQ()
  let block: AppConfig['app']['bullmq'] | undefined
  const app = createApplication({ logger: false, config: conf }).install(
    BullMQ<AppConfig>((b, { config }) => {
      block = config.app.bullmq
      b.backend(bull.classes)
        .config(block)
        .queue(Emails)
        .worker(Emails, { welcome: () => {} })
    }),
  )
  onTestFinished(() => app.close())
  await app.run()

  return { app, block: block!, ...bull }
}

describe('BullMQ configuration', () => {
  it('reads every setting out of the configuration tree, decoded', async () => {
    const { app, block, queues, workers } = await run({
      connection: { url: 'redis://redis.example.com:6380', tls: true },
      prefix: 'staging',
      workers: false,
      drainTimeout: '5s',
    })
    app.container.get(IQueue(Emails))

    expect(block.drainTimeout).toBe(5 * Second)
    expect(queues[0]!.opts).toMatchObject({
      connection: { url: 'redis://redis.example.com:6380', tls: {} },
      prefix: 'staging',
    })
    expect(workers).toEqual([])
  })

  it('refuses a drain timeout the tree gives as a bare number', async () => {
    await expect(run({ connection: { host: 'redis' }, drainTimeout: '20000' })).rejects.toThrow(ErrConfigValidation)
  })
})
