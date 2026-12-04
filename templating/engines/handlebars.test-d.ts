import handlebars from 'handlebars'
import { expectTypeOf, it } from 'vitest'

import type { TemplateEngine } from '../templates.js'
import { handlebarsEngine } from './handlebars.js'

it('takes the Handlebars module and an isolated instance', () => {
  expectTypeOf(handlebarsEngine(handlebars)).toEqualTypeOf<TemplateEngine>()
  expectTypeOf(handlebarsEngine(handlebars.create())).toEqualTypeOf<TemplateEngine>()
})
