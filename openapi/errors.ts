import { ErrCaffeineWebApplication } from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'

import { DEFAULT_DOCUMENT_NAME } from './_default_name.js'

/** Thrown when the configuration of a document cannot produce or serve a correct one. */
export class ErrOpenAPIConfiguration extends ErrCaffeineWebApplication {
  constructor(message: string) {
    super(message, 'ERR_OPENAPI_CONFIGURATION')
    this.name = 'ErrOpenAPIConfiguration'
  }
}

/**
 * Thrown when two operations have the same `operationId`. Give one of them another with `@Operation({ operationId })`.
 */
export class ErrOpenAPIOperationConflict extends ErrCaffeineWebApplication {
  constructor(operationId: string, first: string, second: string) {
    super(
      errMessage(
        `Cannot generate OpenAPI document: duplicate operationId "${operationId}" on "${first}" and "${second}"`,
      )
        .reference('@caffeinejs/openapi', ErrOpenAPIOperationConflict)
        .build(),
      'ERR_OPENAPI_OPERATION_CONFLICT',
    )
    this.name = 'ErrOpenAPIOperationConflict'
  }
}

/** Thrown when two different schemas get the same component name, as two with one `$id` do. */
export class ErrOpenAPISchemaConflict extends ErrCaffeineWebApplication {
  constructor(name: string) {
    super(
      errMessage(`Cannot generate OpenAPI document: two different schemas share the component name "${name}"`)
        .reference('@caffeinejs/openapi', ErrOpenAPISchemaConflict)
        .build(),
      'ERR_OPENAPI_SCHEMA_CONFLICT',
    )
    this.name = 'ErrOpenAPISchemaConflict'
  }
}

/** Thrown by `OpenAPIProvider.docs()` for a name no `openapi()` plugin registered. */
export class ErrOpenAPIDocumentNotFound extends ErrCaffeineWebApplication {
  constructor(name: string, registered: readonly string[]) {
    const plugin = name === DEFAULT_DOCUMENT_NAME ? 'openapi()' : `openapi("${name}")`
    const names = registered.map(n => `"${n}"`).join(', ')

    super(
      errMessage(`Cannot find the OpenAPI document "${name}": no openapi() plugin has registered it`)
        .solutions(
          registered.length === 0
            ? `Register it with .use(${plugin}) on the application`
            : `Ask for one of the registered documents: ${names}`,
          'Read it after await app.bootstrap() or app.run() resolves, once every plugin has registered its document',
        )
        .reference('@caffeinejs/openapi', ErrOpenAPIDocumentNotFound)
        .build(),
      'ERR_OPENAPI_DOCUMENT_NOT_FOUND',
    )
    this.name = 'ErrOpenAPIDocumentNotFound'
  }
}

/** Thrown by `OpenAPIProvider.docs()` when it is called before the server is ready, so before the document exists. */
export class ErrOpenAPIDocumentNotReady extends ErrCaffeineWebApplication {
  constructor(name: string) {
    super(
      errMessage(`Cannot read the OpenAPI document "${name}": it is generated when the server is ready`)
        .solutions('Read it after await app.bootstrap() or app.run() resolves')
        .reference('@caffeinejs/openapi', ErrOpenAPIDocumentNotReady)
        .build(),
      'ERR_OPENAPI_DOCUMENT_NOT_READY',
    )
    this.name = 'ErrOpenAPIDocumentNotReady'
  }
}

/**
 * Thrown by `OpenAPIProvider.docs()` without a name when several documents are registered and none is named `default`.
 */
export class ErrOpenAPIDocumentAmbiguous extends ErrCaffeineWebApplication {
  constructor(registered: readonly string[]) {
    const reads = registered.map(n => `docs("${n}")`).join(', ')

    super(
      errMessage(`Cannot choose an OpenAPI document: ${registered.length} are registered and none is named "default"`)
        .solutions(`Name the one to read: ${reads}`)
        .reference('@caffeinejs/openapi', ErrOpenAPIDocumentAmbiguous)
        .build(),
      'ERR_OPENAPI_DOCUMENT_AMBIGUOUS',
    )
    this.name = 'ErrOpenAPIDocumentAmbiguous'
  }
}
