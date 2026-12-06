import ejs from 'ejs'
import { expectTypeOf, it } from 'vitest'

import type { TemplateEngine } from '../templates.js'
import { ejsEngine } from './ejs.js'

it('takes the EJS module', () => {
  expectTypeOf(ejsEngine(ejs)).toEqualTypeOf<TemplateEngine>()
})

it("takes options typed with EJS's own Options", () => {
  const options: ejs.Options = { async: true }

  expectTypeOf(ejsEngine(ejs, options)).toEqualTypeOf<TemplateEngine>()
})
