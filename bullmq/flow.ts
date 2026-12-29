import type { FlowJob, FlowJobNode } from 'bullmq'

import type { JobRef } from './contract.js'

export interface FlowOptions {
  opts?: FlowJob['opts']
  children?: FlowJobNode[]
}

/**
 * Builds one node of a flow, with the data its job takes: `producer.add(flow(Media.jobs.publish, data, { children }))`.
 */
export function flow<N extends string, D>(
  ref: JobRef<N, D, any>,
  data: NoInfer<D>,
  options: FlowOptions = {},
): FlowJob {
  const { opts, children } = options

  return {
    name: ref.name,
    queueName: ref.queue,
    data,
    ...(opts !== undefined && { opts }),
    ...(children !== undefined && { children }),
  }
}
