import { token } from '@caffeinejs/di'

import type { BullMQRuntime } from './internal/index.js'

// The container keys a contract carries.
export const kKeys = Symbol('@caffeinejs/bullmq:keys')

// Both the label the class is found by and the key its options are stored under.
export const kProcessor = Symbol.for('@caffeinejs/bullmq:processor')
export const kQueueEvents = Symbol.for('@caffeinejs/bullmq:queue-events')

// The name every instance's runtime answers to.
export const kRuntime = token<BullMQRuntime>(Symbol.for('@caffeinejs/bullmq:runtimes'))

export const DEFAULT_INSTANCE = 'default'
