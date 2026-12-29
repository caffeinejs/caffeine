# Reference

What an OpenAPI document takes from an application's routes, how to change it, and who can read it.

```ts
import { createWebApplication } from '@caffeinejs/http'
import { OpenAPI, openapi } from '@caffeinejs/openapi'

createWebApplication()
  .install(OpenAPI())
  .use(openapi(o => o.info({ title: 'Shop', version: '1.0.0' })))
```

## Scope and names

1. Used on the application or a listener, `openapi()` documents every route of that server. Used on a router or a
   controller, it documents that one's routes and serves the document under its path.
2. A document's name is registered once. A router mounted at two places, or on two servers, cannot carry an
   `openapi()`: start-up fails with `ErrOpenAPIConfiguration`.
3. `include(fn)` reads `route.url`, the path as the document lists it, in route syntax: `/admin/orders/:id`. It leaves out
   the base path, and holds a `@Prefix`, which `route.group.path` does not.
4. A document that names no server lists the application's base path as its server.

| Endpoint      | `default`       | A document named `admin` | Switched off with |
| ------------- | --------------- | ------------------------ | ----------------- |
| JSON          | `/openapi.json` | `/openapi/admin.json`    | `.json(false)`    |
| YAML          | `/openapi.yaml` | `/openapi/admin.yaml`    | `.yaml(false)`    |
| Documentation | `/docs`         | `/docs/admin`            | `.docs(false)`    |

The documentation page needs the JSON endpoint and the optional peer `@scalar/api-reference`.

`config(node)` reads the settings from the configuration tree, and what another method of the builder sets wins over it.
`routes`, `ui`, `infer`, `errors` and `securitySchemes` merge key by key. Anything else is replaced whole: `info({...})`
drops a configured `description` it does not repeat.

## What the document reads

| Part of an operation | Comes from                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `operationId`        | `@Operation`, else `operationId(fn)`, else `<group>_<handler>`, such as `Pets_list`               |
| Tag                  | `@Operation`'s `tags`, else `tagFor(fn)`, else `@APIGroup`, else the controller's name            |
| Parameters           | `@Schema`, then the handler's named pickers, the route's constraints and the path                 |
| Request body         | `@Schema({ body })`, else the file and body pickers. `@Consumes` sets the media types of a schema |
| Responses            | `@Schema({ response })`, `@Status`, `@Produces` and `@Header`                                     |
| Security             | `@Authorize`, `@Roles` and `@AllowAnonymous`, with the schemes of `Authentication(...)`           |

1. Pin an `operationId` that a generated client uses with `@Operation({ operationId })`: the default changes when the class
   or the method is renamed.
2. A schema with an `$id` becomes a component named after the last segment of the `$id`. Two different schemas that end in
   one segment, such as `/v1/Pet` and `/v2/Pet`, fail start-up with `ErrOpenAPISchemaConflict`: name them apart with
   `schemaName(fn)`. A schema with no name can still become a component under `dedupeComponents()`, which makes one up.
3. A route path is translated: `/:id?` gives one path with the segment and one without, `/:id(^\d+$)` a `pattern`, and `/*`
   a parameter named `wildcard`.
4. An authentication scheme registered with a bare `addStrategy` cannot be described: declare it with
   `securityScheme(name, scheme)`.
5. OpenAPI 3.1.1 cannot describe a method such as QUERY. The route is left out with a warning, unless the document is
   `version('3.2.0')`.

## Inferred responses

These are added when the route does not declare the status itself. `errors({...})` changes the statuses, `infer({...})`
switches them off, and `errorSchema(schema)` replaces their body.

| Status          | Added to a route that                                  |
| --------------- | ------------------------------------------------------ |
| `422`           | Validates its body                                     |
| `400`           | Validates path parameters, the query string or headers |
| `401` and `403` | Requires authorization                                 |

An error that an application throws, such as a 404, is documented only when `@Schema({ response })` or `@Operation`
declares it.

## Leaving routes out

| To leave out              | Write                                                            |
| ------------------------- | ---------------------------------------------------------------- |
| A route                   | `@Operation({ hidden: true })`, or `.config({ openapi: false })` |
| A controller              | `@APIGroup({ name, hidden: true })`                              |
| A route, from its schema  | `@Schema({ hide: true })`                                        |
| A router                  | `.detail({ internal: true })`                                    |
| Routes, from one document | `include(fn)`                                                    |

A route left out is still served and validated.

## Decorators

What `@Operation` sets merges over what the document derives, but its `security` and `servers` replace it. Its
`requestBody` only adds to a body the document derives from a schema or a picker: a route with neither gets no body from
it. A route whose
`@Operation` sets `responses`, `parameters`, `requestBody`, `security`, `servers` or an `x-` key takes none of the
`security`, `servers` and `responses` of its `@APIGroup`: repeat them there.

## Protecting the document

The endpoints are public unless `secure(...)` protects them:

```ts
.use(openapi(o => o.secure(s => s.schemes('Bearer').roles('docs'))))
```

1. With no role and no policy, the caller must meet what a bare `@Authorize()` asks for. A policy alone asks for what that
   policy requires, and nothing more.
2. An application with authentication that serves a public document gets a warning at start-up. `public()` states that it is
   intended.
3. The page sends its requests straight from the browser. A `proxyUrl` in `ui({...})` relays each one, credentials
   included, through that host.

## An imported document

`document(object)` and `specification({ path })` serve a document written by hand, and nothing is read from the routes.
`transformDocument(fn)` still runs. It is not validated by default: turn that on with `validate()`, or with
`validate: true` in the configuration. A relative path is resolved against
the working directory of the process.

## Reading the document in code

`OpenAPIProvider` holds the documents by name, also when no endpoint serves them. They exist once `app.bootstrap()` or
`app.run()` resolves, and are frozen: copy one with `structuredClone` before you change it.

```ts
const document = app.container.get(OpenAPIProvider).docs('admin')
```
