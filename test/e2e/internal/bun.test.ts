import { describe, expect, it } from 'vitest'

import { startBun } from './bun.js'

describe('startBun', () => {
  it('passes over a JSON line that names no origin, and resolves with the origin printed after it', async () => {
    const started = await startBun(new URL('../_testdata/late_origin.ts', import.meta.url), [])
    await started.close()

    expect(started.origin).toBe('http://127.0.0.1:1')
  })
})
