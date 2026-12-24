import { randomBytes } from 'node:crypto'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import pg from 'pg'
import { describe, expect, it } from 'vitest'

import { CaffeineDistLock } from '../../../distlock.js'
import { DEFAULT_DIST_LOCK_OPTIONS } from '../../../options.js'
import { PostgresLockBackend } from '../index.js'
import { POSTGRES_URL, postgresUp } from './server.js'

const SERVICES = 20
const ROUNDS = 10

const up = await postgresUp()

describe.skipIf(!up)('the lock service on PostgreSQL', () => {
  it(
    `keeps a read-modify-write free of lost updates across ${SERVICES} lock services`,
    { timeout: 120_000 },
    async () => {
      const table = `locks_${randomBytes(6).toString('hex')}`
      const counter = `${table}_counter`
      const locks = new pg.Pool({ connectionString: POSTGRES_URL, max: 20 })
      const work = new pg.Pool({ connectionString: POSTGRES_URL, max: 5 })
      const backend = new PostgresLockBackend(locks, { table })
      const services = Array.from(
        { length: SERVICES },
        () => new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, newNoopLogger()),
      )

      try {
        for (const statement of PostgresLockBackend.schema(table)) {
          await locks.query(statement)
        }
        await work.query(`CREATE TABLE ${counter} (n int NOT NULL)`)
        await work.query(`INSERT INTO ${counter} VALUES (0)`)

        const read = async (): Promise<number> =>
          (await work.query<{ n: number }>(`SELECT n FROM ${counter}`)).rows[0].n

        const settled = await Promise.allSettled(
          services.map(async service => {
            for (let round = 0; round < ROUNDS; round++) {
              // Read and written in two statements: two sections that overlap lose an update.
              await service.withLock(
                'counter',
                async () => {
                  const n = await read()
                  await work.query(`UPDATE ${counter} SET n = $1`, [n + 1])
                },
                { wait: 30 * Second, retryDelay: 5 * Millisecond },
              )
            }
          }),
        )

        expect(settled.filter(result => result.status === 'rejected')).toEqual([])
        expect(await read()).toBe(SERVICES * ROUNDS)
      } finally {
        await Promise.all(services.map(service => service.onDestroy()))
        await work.query(`DROP TABLE IF EXISTS ${counter}`)
        await locks.query(`DROP TABLE IF EXISTS ${table}`)
        await Promise.all([locks.end(), work.end()])
      }
    },
  )
})
