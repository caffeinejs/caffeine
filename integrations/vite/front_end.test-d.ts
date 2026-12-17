import type { IContext } from '@caffeinejs/http'
import { expectTypeOf } from 'vitest'

import { frontEnd } from './front_end.js'

interface ServerEntry {
  render(): string
}

declare const ctx: IContext

// Not `any`: a page that names no type cannot call the module unchecked.
expectTypeOf((await frontEnd(ctx)).server).toBeUnknown()
expectTypeOf((await frontEnd<ServerEntry>(ctx)).server).toEqualTypeOf<ServerEntry>()
