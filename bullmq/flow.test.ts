import { describe, expect, it } from 'vitest'

import { job, queue } from './contract.js'
import { flow } from './flow.js'

const Media = queue('media', { publish: job<{ albumID: string }>(), resize: job<{ url: string }>() })

describe('flow', () => {
  it('builds the node BullMQ takes, children included', () => {
    const child = flow(Media.jobs.resize, { url: 'https://example.com/1.png' })

    expect(flow(Media.jobs.publish, { albumID: '1' }, { opts: { attempts: 2 }, children: [child] })).toStrictEqual({
      name: 'publish',
      queueName: 'media',
      data: { albumID: '1' },
      opts: { attempts: 2 },
      children: [{ name: 'resize', queueName: 'media', data: { url: 'https://example.com/1.png' } }],
    })
  })

  it('leaves out what was not given', () => {
    expect(Object.keys(flow(Media.jobs.resize, { url: 'https://example.com/1.png' }))).toEqual([
      'name',
      'queueName',
      'data',
    ])
  })
})
