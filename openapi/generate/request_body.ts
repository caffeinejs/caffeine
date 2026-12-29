import { hasFileSchema } from '@caffeinejs/application/schema'
import type { Route } from '@caffeinejs/http'

import type { RequestBodyObject, SchemaObject } from '../spec/spec.js'
import type { ComponentRegistry } from './components.js'

/** Methods whose request body the HTTP engine never reads, whatever else the route declares. */
const BODYLESS = new Set(['GET', 'HEAD', 'TRACE'])

/** Whether the HTTP engine reads a request body on `method`. */
export function carriesBody(method: string): boolean {
  return !BODYLESS.has(method.toUpperCase())
}

/** Pickers that mean the handler reads a multipart upload. */
const MULTIPART_PICKERS = new Set([
  'multipart:file',
  'multipart:files',
  'multipart:formdata',
  'multipart:parts',
  'multipart:stream',
  'multipart:streams',
])

/** Pickers naming a single file field, which is what lets the synthesized schema name its properties. */
const NAMED_FILE_PICKERS = new Set(['multipart:file', 'multipart:stream'])

/**
 * Derives an operation's request body from the body schema and the pickers of its route, or `undefined` when it has
 * none.
 */
export function deriveRequestBody(
  route: Route,
  registry: ComponentRegistry,
  context: string,
): RequestBodyObject | undefined {
  if (route.methods.every(method => !carriesBody(method))) {
    return undefined
  }

  const authored = route.schema?.body
  const multipart = route.parameters.some(picker => MULTIPART_PICKERS.has(picker.type)) || hasFileSchema(authored)

  if (authored !== undefined) {
    const schema = registry.register(authored, 'input', `${context} body`)
    const content: RequestBodyObject['content'] = {}
    for (const mediaType of requestMediaTypes(route, multipart)) {
      content[mediaType] = { schema }
    }
    return { required: true, content }
  }

  if (multipart) {
    return {
      required: true,
      content: { 'multipart/form-data': { schema: multipartSchema(route) } },
    }
  }

  // A `$p.body()` with no schema still proves a body exists; its shape is simply unknown.
  if (route.parameters.some(picker => picker.type === 'body')) {
    const content: RequestBodyObject['content'] = {}
    for (const mediaType of requestMediaTypes(route, false)) {
      content[mediaType] = {}
    }
    return { required: true, content }
  }

  return undefined
}

/**
 * The media types a request body may arrive as: those `@Consumes` declares, else multipart for a file upload, else
 * JSON.
 */
function requestMediaTypes(route: Route, multipart: boolean): string[] {
  const declared = route.accept.filter(value => value !== '')
  if (declared.length > 0) {
    return [...new Set(declared)]
  }

  return [multipart ? 'multipart/form-data' : 'application/json']
}

/** The `multipart/form-data` schema of the files a handler's pickers read, none of them required. */
function multipartSchema(route: Route): SchemaObject {
  const properties: Record<string, SchemaObject> = {}
  let open = false

  for (const picker of route.parameters) {
    if (!MULTIPART_PICKERS.has(picker.type)) {
      continue
    }

    if (NAMED_FILE_PICKERS.has(picker.type) && picker.name !== undefined) {
      properties[picker.name] = { type: 'string', format: 'binary' }
    } else {
      open = true
    }
  }

  const named = Object.keys(properties).length > 0

  if (!named) {
    return { type: 'object', additionalProperties: true }
  }

  return {
    type: 'object',
    properties,
    ...(open ? { additionalProperties: true } : {}),
  }
}
