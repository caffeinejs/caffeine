import { inject } from 'vitest'

import { buildApp } from './app.js'

/** The shop on the front end `vitest.globalsetup.ts` built, whatever `NODE_ENV` says. */
export function builtApp(): ReturnType<typeof buildApp> {
  return buildApp({
    front: v => {
      v.outDir(inject('build')).dev(false)
    },
  })
}
