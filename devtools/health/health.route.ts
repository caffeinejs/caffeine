import { ProblemSchema, Router } from '@caffeinejs/http'

import { toolRoutes, type ToolRouter } from '../tool.js'
import { HealthSchema, ProbeSchema } from './health.schema.js'
import type { HealthTool } from './health.tool.js'

const health: ToolRouter<HealthTool, '/health'> = new Router('/health')

const all = health
  .get('')
  .schema({ response: { 200: HealthSchema } })
  .handler((_, { tool }) => tool.health())

const one = health
  .get('/:group')
  .schema({ response: { 200: ProbeSchema, 404: ProblemSchema } })
  .handler((ctx, { tool }) => tool.group(ctx.req.param().group))

export function healthRouter(tool: HealthTool) {
  return toolRoutes(tool, all, one)
}
