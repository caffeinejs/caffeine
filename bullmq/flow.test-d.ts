import { event, job, queue } from './contract.js'
import { flow } from './flow.js'

/** Each node takes its own job's data. Only the types check it, so `npm run test:typecheck` is the test. */

const Media = queue(
  'media',
  {
    publish: job<{ albumID: string }>(),
    resize: job<{ url: string }>(),
  },
  { events: { published: event<{ url: string }>() } },
)

flow(
  Media.jobs.publish,
  { albumID: '1' },
  { opts: { attempts: 2 }, children: [flow(Media.jobs.resize, { url: 'https://example.com/1.png' })] },
)

// @ts-expect-error — that is the data of `resize`.
flow(Media.jobs.publish, { url: 'https://example.com/1.png' })

// @ts-expect-error — a child's data is checked like its parent's.
flow(Media.jobs.publish, { albumID: '1' }, { children: [flow(Media.jobs.resize, { albumID: '1' })] })

// @ts-expect-error — an event is not a job.
flow(Media.events.published, { url: 'a' })
