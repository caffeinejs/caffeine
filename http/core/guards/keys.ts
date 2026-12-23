import { token } from '@caffeinejs/di'

import type { RouteGuard } from './guard.js'

export const kGlobalGuards = token<RouteGuard[]>(Symbol('caffeine:http:global-guards'))
