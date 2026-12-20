import { describe, expect, it } from 'vitest'

import * as api from './index.js'

// The package entry is what an application imports. Pinning its runtime exports makes adding or dropping one a
// deliberate change, reviewed here, rather than a side effect of editing a barrel.
describe('@caffeinejs/bullmq', () => {
  it('exports exactly its public runtime surface', () => {
    expect(Object.keys(api).sort()).toEqual([
      '$flowProducer',
      '$job',
      '$queue',
      '$queueEvents',
      '$worker',
      'BullMQ',
      'ErrBullMQ',
      'ErrBullMQConfiguration',
      'ErrBullMQInvalidJobData',
      'ErrBullMQUnknownJob',
      'JobHandler',
      'JobScope',
      'JobScoped',
      'OnJobError',
      'OnQueueEvent',
      'OnWorkerEvent',
      'QueueEventsHandler',
      'QueueProcessor',
      'flow',
      'job',
      'queue',
    ])
  })
})
