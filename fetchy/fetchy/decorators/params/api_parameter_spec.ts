import type { MethodBuilder } from '../registrar/builders.js'

export interface APIParameterApplyContext {
  spec: MethodBuilder
  index: number
}

/**
 * Binds one argument of an operation to a part of the request. `Param()`, `Query()`, `Body()` and the like each return
 * one, for `@Params([...])`.
 */
export interface APIParameterSpec {
  apply(ctx: APIParameterApplyContext): void
}
