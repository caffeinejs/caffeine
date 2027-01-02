import { newNoopLogger } from '@caffeinejs/application/logger'
import { describe, expect, it, vi } from 'vitest'

import { IdempotencyConfig } from './idempotency.config.js'

describe('IdempotencyConfig', () => {
  // PostgreSQL drops the idle connections when it restarts, and Node.js ends the process on an `error` event nobody
  // listens for. `pg` attaches the client to the error, with the host, the user and the keys of its connection.
  it('logs why the pool lost each connection, without the client, instead of ending the process', async () => {
    const warn = vi.fn()
    const pool = new IdempotencyConfig().pool({ ...newNoopLogger(), warn })

    for (const reason of ['restarted', 'failed over']) {
      pool.emit('error', Object.assign(new Error(reason), { client: { host: 'db.internal' } }))
    }

    const logged = warn.mock.calls.map(call => JSON.stringify(call))
    expect(logged).toEqual([expect.stringContaining('restarted'), expect.stringContaining('failed over')])
    expect(logged.join()).not.toContain('db.internal')
    await pool.end()
  })
})
