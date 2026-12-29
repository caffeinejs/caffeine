import { errMessage } from '@caffeinejs/std/err'

import { ErrCaffeine } from '../error.js'

/** Thrown when a schema to convert names a type JSON Schema does not define, such as `undefined`, `void` or `Date`. */
export class ErrSchemaNotRepresentable extends ErrCaffeine {
  constructor(
    readonly context: string,
    readonly path: string,
    readonly jsonType: string,
    ...solutions: string[]
  ) {
    super(
      errMessage(
        `Cannot represent the "${context}" schema as JSON Schema: ${path === '' ? 'the root schema' : `"${path}"`}` +
          ` has type "${jsonType}", which JSON Schema does not define`,
      )
        .solutions(...solutions)
        .reference('@caffeinejs/application', ErrSchemaNotRepresentable)
        .build(),
      'ERR_SCHEMA_NOT_REPRESENTABLE',
    )
  }
}

/** Thrown when a Standard Schema cannot be converted to JSON Schema. */
export class ErrSchemaConversion extends ErrCaffeine {
  constructor(
    readonly vendor: string,
    readonly context: string,
    reason: string,
    cause?: unknown,
  ) {
    super(
      errMessage(`Cannot convert the "${context}" schema to JSON Schema: ${reason}`)
        .solutions(
          'Declare the schema with the "$t" dialect from "@caffeinejs/application/schema", which is JSON Schema' +
            ' already',
          `Keep the "${vendor}" schema free of constructs that have no JSON Schema equivalent, such as transforms` +
            ' and custom refinements',
          'Move validation that cannot be expressed as JSON Schema into the handler',
        )
        .reference('@caffeinejs/application', ErrSchemaConversion)
        .build(),
      'ERR_SCHEMA_CONVERSION',
      cause,
    )
  }
}
