import { $t } from '@caffeinejs/application/schema'
import { Router } from '@caffeinejs/http'

import { toolRoutes, type ToolRouter } from '../tool.js'
import { SecuritySchema, ServerRoutesSchema } from './routes.schema.js'
import type { RoutesTool } from './routes.tool.js'

const routes: ToolRouter<RoutesTool, '/routes'> = new Router('/routes')

const list = routes
  .get('')
  .schema({
    querystring: $t.Object({ server: $t.Optional($t.String()) }),
    response: { 200: $t.Array(ServerRoutesSchema) },
  })
  .handler((ctx, { tool }) => tool.servers(ctx.req.query().server))

const security = routes
  .get('/security')
  .schema({ response: { 200: SecuritySchema } })
  .handler((_, { tool }) => tool.security())

export function routesRouter(tool: RoutesTool) {
  return toolRoutes(tool, list, security)
}
