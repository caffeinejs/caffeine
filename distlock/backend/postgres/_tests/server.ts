import { connect as dial } from 'node:net'

/** The dockerized PostgreSQL of `test/services/postgres`, unless `POSTGRES_URL` names another. */
export const POSTGRES_URL = process.env.POSTGRES_URL ?? 'postgres://caffeine@127.0.0.1:5432/caffeine'

/**
 * Whether the server answers. One that is down skips a spec, except under `CAFFEINE_E2E_STRICT=1`, as CI runs, where
 * this throws.
 */
export async function postgresUp(): Promise<boolean> {
  const { hostname, port } = new URL(POSTGRES_URL)
  const up = await new Promise<boolean>(resolve => {
    const socket = dial({ host: hostname, port: Number(port || 5432), timeout: 2000 })
    const done = (reached: boolean) => {
      socket.destroy()
      resolve(reached)
    }

    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })

  if (!up && process.env.CAFFEINE_E2E_STRICT === '1') {
    throw new Error('Cannot run e2e: "postgres" is not reachable')
  }

  return up
}
