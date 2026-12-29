import { Router } from '@caffeinejs/http'

import { toolRoutes, type ToolRouter } from '../tool.js'
import { InfoSchema } from './info.schema.js'
import type { InfoTool } from './info.tool.js'

const info: ToolRouter<InfoTool, '/info'> = new Router('/info')

const read = info
  .get('')
  .schema({ response: { 200: InfoSchema } })
  .handler((_, { tool }) => tool.read())

export function infoRouter(tool: InfoTool) {
  return toolRoutes(tool, read)
}
