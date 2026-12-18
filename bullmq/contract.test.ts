import { $t } from '@caffeinejs/application/schema'
import { describe, expect, it } from 'vitest'

import { job, queue } from './contract.js'
import { $queue, $queueEvents, $worker } from './tokens.js'

describe('queue contract', () => {
  it('gives each job its name, its queue and its schema', () => {
    const schema = $t.Object({ url: $t.String() })
    const Media = queue('media', { resize: job({ data: schema }), publish: job<{ albumID: string }>() })

    expect(Media.name).toBe('media')
    expect(Media.jobs.resize).toEqual({ name: 'resize', queue: 'media', data: schema })
    expect(Media.jobs.resize.data).toBe(schema)
    expect(Media.jobs.publish).toEqual({ name: 'publish', queue: 'media' })
    expect(Object.keys(Media.jobs)).toEqual(['resize', 'publish'])
  })

  it('cannot be changed once declared', () => {
    const Media = queue('media', { resize: job() })

    expect(Object.isFrozen(Media)).toBe(true)
    expect(Object.isFrozen(Media.jobs)).toBe(true)
    expect(Object.isFrozen(Media.jobs.resize)).toBe(true)
  })

  it('has keys of its own, so two contracts of one name never share a binding', () => {
    const first = queue('media', { resize: job() })
    const second = queue('media', { resize: job() })

    expect($queue(first)).toBe($queue(first))
    expect(
      new Set([
        $queue(first),
        $worker(first),
        $queueEvents(first),
        $queue(second),
        $worker(second),
        $queueEvents(second),
      ]).size,
    ).toBe(6)
  })
})
