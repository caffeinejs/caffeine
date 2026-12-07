// What the Bun project hands the suites in place of `platform/node.testkit.ts`: `node()` hands back `bun()`.
import { bun } from '@caffeinejs/http-bun'

export const ADAPTER: 'node' | 'bun' = 'bun'
export const node = (): ReturnType<typeof bun> => bun()
