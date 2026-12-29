import type { AnySchema } from '@caffeinejs/application/schema'
import type { Route } from '@caffeinejs/http'

import type { ParameterLocation, ParameterObject, SchemaObject } from '../spec/spec.js'
import type { ComponentRegistry } from './components.js'
import type { PathParameter } from './paths.js'

/** Maps a `RouteValidationSchema` slot to where its properties travel. */
const SLOTS: Array<[slot: 'params' | 'querystring' | 'headers', location: ParameterLocation]> = [
  ['params', 'path'],
  ['querystring', 'query'],
  ['headers', 'header'],
]

/**
 * Headers that carry a credential, which `securitySchemes` describes and the specification keeps out of the parameters.
 */
const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie'])

/** Derives an operation's parameters from the path, schemas, pickers and constraints of its route. */
export function deriveParameters(
  route: Route,
  pathParams: PathParameter[],
  registry: ComponentRegistry,
  context: string,
): ParameterObject[] {
  const found = new Map<string, ParameterObject>()
  const key = (name: string, location: ParameterLocation) => `${location}:${name}`

  for (const [slot, location] of SLOTS) {
    const authored = route.schema?.[slot]
    if (authored === undefined) {
      continue
    }

    for (const parameter of fromObjectSchema(authored, location, registry, `${context} ${slot}`)) {
      found.set(key(parameter.name, parameter.in), parameter)
    }
  }

  for (const picked of fromPickers(route)) {
    const id = key(picked.name, picked.in)
    if (!found.has(id)) {
      found.set(id, picked)
    }
  }

  for (const header of fromConstraints(route)) {
    const id = key(header.name, 'header')
    if (!found.has(id)) {
      found.set(id, header)
    }
  }

  // The template is the last word on path parameters: one without a Parameter Object is a spec violation, and
  // a schema that declared a path property the template does not carry is not a path parameter at all.
  const inTemplate = new Set(pathParams.map(p => p.name))
  for (const param of pathParams) {
    const id = key(param.name, 'path')
    const existing = found.get(id)

    found.set(id, {
      ...(existing ?? { name: param.name, in: 'path', schema: { type: 'string' } }),
      name: param.name,
      in: 'path',
      required: true,
      ...(param.pattern === undefined ? {} : { schema: withPattern(existing?.schema, param.pattern) }),
      ...(param.wildcard === true
        ? { description: existing?.description ?? 'Matches the remainder of the path', 'x-caffeine-wildcard': true }
        : {}),
    })
  }

  for (const [id, parameter] of [...found]) {
    if (parameter.in === 'path' && !inTemplate.has(parameter.name)) {
      found.delete(id)
    }
  }

  return [...found.values()]
}

/** Explodes one object schema into a parameter per property. */
function fromObjectSchema(
  authored: AnySchema,
  location: ParameterLocation,
  registry: ComponentRegistry,
  context: string,
): ParameterObject[] {
  // Registered rather than converted directly so a `$id` on the slot still reaches components — but the
  // properties themselves are what becomes parameters, so a slot that resolved to a bare `$ref` has nothing
  // to explode and is skipped.
  const schema = registry.register(authored, 'input', context)
  const properties = schema.properties

  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return []
  }

  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : [])

  return Object.entries(properties as Record<string, unknown>)
    .filter(([name]) => !(location === 'header' && CREDENTIAL_HEADERS.has(name.toLowerCase())))
    .map(([name, value]) => {
      const property = (typeof value === 'object' && value !== null ? value : {}) as SchemaObject
      const { description, deprecated, ...rest } = property

      return {
        name,
        in: location,
        // A path parameter is required by definition; elsewhere the object's `required` list decides.
        required: location === 'path' ? true : required.has(name),
        ...(typeof description === 'string' ? { description } : {}),
        ...(deprecated === true ? { deprecated: true } : {}),
        schema: rest,
      } satisfies ParameterObject
    })
}

/** The parameters a route's named `$p` pickers read, each typed as a string. */
function fromPickers(route: Route): ParameterObject[] {
  const parameters: ParameterObject[] = []

  for (const picker of route.parameters) {
    const location = PICKER_LOCATIONS[picker.type]
    if (location === undefined || picker.name === undefined) {
      continue
    }

    if (location === 'header' && CREDENTIAL_HEADERS.has(picker.name.toLowerCase())) {
      continue
    }

    parameters.push({
      name: picker.name,
      in: location,
      required: location === 'path',
      schema: { type: 'string' },
    })
  }

  return parameters
}

/** A required header parameter for each route constraint that reads a header, such as `Accept-Version`. */
function fromConstraints(route: Route): ParameterObject[] {
  const constraints = route.options.constraints
  if (constraints === undefined || constraints === null) {
    return []
  }

  const parameters: ParameterObject[] = []
  for (const resolved of constraints.values()) {
    if (resolved.header === undefined || CREDENTIAL_HEADERS.has(resolved.header.toLowerCase())) {
      continue
    }

    parameters.push({ name: resolved.header, in: 'header', required: true, schema: { type: 'string' } })
  }

  return parameters
}

const PICKER_LOCATIONS: Record<string, ParameterLocation | undefined> = {
  params: 'path',
  query: 'query',
  header: 'header',
  cookie: 'cookie',
  'cookie:signed': 'cookie',
}

function withPattern(schema: SchemaObject | undefined, pattern: string): SchemaObject {
  return { type: 'string', ...schema, pattern }
}
