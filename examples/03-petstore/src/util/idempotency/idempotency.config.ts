import { Logger } from '@caffeinejs/application/logger'
import { Configuration, OnLifecycle, Provides, token } from '@caffeinejs/di'
import { IdempotencyStore } from '@caffeinejs/idempotency'
import { PostgresIdempotencyStore, type PostgresClient } from '@caffeinejs/idempotency/store/postgres'
import { Second } from '@caffeinejs/std/duration'
import { Pool } from 'pg'

import type { Prisma } from '../../../generated/prisma/client.js'

const kIdempotencyPool = token<Pool>(Symbol.for('petstore.idempotency.pool'))

// Records live in the application's own database, so every instance shares them, in the `idempotency_records` table
// the Prisma migrations create. The store takes a `pg` pool and never connects or closes it, so the container does
// both: the pool connects on its first query and is ended on dispose, after the server has stopped.
@Configuration()
export class IdempotencyConfig {
  @OnLifecycle({ destroy: pool => pool.end() })
  @Provides(kIdempotencyPool, [Logger])
  pool(logger: Logger): Pool {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      // Per statement, together below the service's storeTimeout, 5 * Second by default: a blocked statement is
      // canceled, and answers, before the service gives up on it.
      connectionTimeoutMillis: 2 * Second,
      statement_timeout: 2 * Second,
      // Above it: drops a connection whose server never answers.
      query_timeout: 10 * Second,
    })
    // Without a listener, an idle connection the server drops ends the process. The pool opens another when needed.
    // The message alone: `pg` attaches the client to the error, with the host, the user and the keys of its connection.
    pool.on('error', err => logger.warn(`Lost an idle connection of the idempotency pool: ${err.message}`))

    return pool
  }

  @Provides(IdempotencyStore, [kIdempotencyPool])
  store(pool: Pool): IdempotencyStore {
    return new PostgresIdempotencyStore(pool)
  }
}

/**
 * A Prisma interactive transaction as the client the PostgreSQL store writes through, so the idempotency record
 * commits or rolls back with the rows written in it. The store and Prisma share one database.
 */
export function prismaTransaction(tx: Prisma.TransactionClient): PostgresClient {
  return {
    query: async (text, values = []) => ({ rows: await tx.$queryRawUnsafe<unknown[]>(text, ...values) }),
  }
}
