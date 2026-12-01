import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { MultipartConfig } from '../core/multipart/multipart.js'

/** The `multipart()` plugin's block. */
export const MultipartConfigSchema = $t.Object({
  maxFileSize: $t.Optional($t.Bytes()),
  maxFieldSize: $t.Optional($t.Bytes()),
  maxFiles: $t.Optional($t.Integer({ minimum: 0 })),
  maxFields: $t.Optional($t.Integer({ minimum: 0 })),
})

type _Satisfies = SchemaSatisfies<MultipartConfig, InferConfig<typeof MultipartConfigSchema>>
