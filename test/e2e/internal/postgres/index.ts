import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'

import pg from 'pg'

/** The dockerized PostgreSQL of `test/services/postgres`, unless `POSTGRES_URL` names another. */
export const POSTGRES_URL = process.env.POSTGRES_URL ?? 'postgres://caffeine:caffeine@127.0.0.1:5432/caffeine'

export function reachable(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url)

  return new Promise(resolve => {
    const socket = connect({ host: hostname, port: Number(port || 5432), timeout: 2000 })
    const done = (up: boolean) => {
      socket.destroy()
      resolve(up)
    }

    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

export function newPool(max = 20): pg.Pool {
  return new pg.Pool({ connectionString: POSTGRES_URL, max })
}

/** A table name of its own per spec, so specs and runs never share rows. */
export function tableName(): string {
  return `idem_${randomBytes(6).toString('hex')}`
}
