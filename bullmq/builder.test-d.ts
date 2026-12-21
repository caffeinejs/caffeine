import { token } from '@caffeinejs/di'
import { createPostgresBackend, type Telemetry, withBackend } from 'bullmq'
import { Redis } from 'ioredis'

import { job, queue } from './contract.js'
import { BullMQ } from './feature.js'
import { otel } from './otel/index.js'

/** What the builder refuses. Only the types check it, so `npm run test:typecheck` is the test. */

interface AppConfig {
  bullmq: { prefix: string }
}

const Emails = queue('emails', {
  welcome: job<{ userID: string }>(),
  digest: job<{ day: string }, number>(),
})

BullMQ<AppConfig>((b, { config }) => {
  b.config(config.bullmq)

  // @ts-expect-error — a key the configuration lacks.
  b.config(config.bullMQ)

  // Workers without a class

  b.worker(
    Emails,
    {
      welcome: async job => void job.data.userID,
      digest: (job, _token, signal) => (signal?.aborted === true ? 0 : job.data.day.length),
    },
    { concurrency: 5 },
  )
  b.worker(Emails, new URL('./emails.js', import.meta.url), { useWorkerThreads: true })
  b.worker(Emails, '/emails.js')

  // @ts-expect-error — `digest` has no handler.
  b.worker(Emails, { welcome: () => undefined })

  // @ts-expect-error — the contract has no such job.
  b.worker(Emails, { welcome: () => undefined, digest: () => 1, goodbye: () => undefined })

  // @ts-expect-error — `digest` returns a number.
  b.worker(Emails, { welcome: () => undefined, digest: () => 'done' })

  // Connections

  b.connection({ host: 'localhost' }, { skipVersionCheck: true })
  b.connection({ url: 'redis://localhost' })
  b.connection(new Redis({ lazyConnect: true }))
  b.connection(token<Redis>(Symbol('redis')))
  b.connection(Redis)

  // @ts-expect-error — it would be read as a container key.
  b.connection('redis://localhost')

  // A queue's own connection

  b.queue(Emails, { connection: { host: 'localhost' } })
  b.queue(Emails, { connection: new Redis({ lazyConnect: true }) })
  b.queue(Emails, { connection: token<Redis>(Symbol('redis')) })
  b.queue(Emails, { connection: Redis })

  // @ts-expect-error — it would be read as a container key.
  b.queue(Emails, { connection: 'redis://localhost' })

  b.queue(Emails, {
    worker: { connection: token<Redis>(Symbol('redis')) },
    queueEvents: { connection: new Redis({ lazyConnect: true }) },
    queueEventsProducer: { connection: { host: 'localhost' } },
  })

  // @ts-expect-error — a queue's worker takes a connection and its flags only.
  b.queue(Emails, { worker: { concurrency: 5 } })

  // @ts-expect-error — it would be read as a container key.
  b.queue(Emails, { queueEventsProducer: { connection: 'redis://localhost' } })

  b.worker(Emails, { welcome: () => undefined, digest: () => 1 }, { connection: { host: 'localhost' } })
  b.defaultWorkerOptions({ connection: token<Redis>(Symbol('redis')) })

  b.flowProducer({ connection: { host: 'localhost' } })
  b.flowProducer({ connection: token<Redis>(Symbol('redis')), skipVersionCheck: true })

  // @ts-expect-error — it would be read as a container key.
  b.flowProducer({ connection: 'redis://localhost' })

  // @ts-expect-error — the instance decides the prefix.
  b.flowProducer({ prefix: 'other' })

  // Telemetry

  b.telemetry(otel())
  b.telemetry({} as Telemetry)
  b.telemetry(token<Telemetry>(Symbol('telemetry')))

  // @ts-expect-error — a key of something that is not a telemetry.
  b.telemetry(token<Redis>(Symbol('redis')))

  // @ts-expect-error — it would be read as a container key.
  b.telemetry('telemetry')

  b.backend(withBackend(createPostgresBackend))

  // Classes of two stores must not mix, so a backend names every one.
  const { Queue, Worker, QueueEvents, QueueEventsProducer, FlowProducer } = withBackend(createPostgresBackend)
  b.backend({ Queue, Worker, QueueEvents, QueueEventsProducer, FlowProducer })

  // @ts-expect-error — no `Queue`.
  b.backend({ Worker, QueueEvents, QueueEventsProducer, FlowProducer })

  // @ts-expect-error — no `Worker`.
  b.backend({ Queue, QueueEvents, QueueEventsProducer, FlowProducer })

  // @ts-expect-error — no `QueueEvents`.
  b.backend({ Queue, Worker, QueueEventsProducer, FlowProducer })

  // @ts-expect-error — no `QueueEventsProducer`.
  b.backend({ Queue, Worker, QueueEvents, FlowProducer })

  // @ts-expect-error — no `FlowProducer`.
  b.backend({ Queue, Worker, QueueEvents, QueueEventsProducer })

  b.connection({ connectionString: 'postgres://localhost/app', schema: 'bullmq', migrate: true })
})
