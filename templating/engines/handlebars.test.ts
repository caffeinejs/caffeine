import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import handlebars from 'handlebars'
import { afterEach, describe, expect, it } from 'vitest'

import { Templating } from '../feature.js'
import { memoryLoader } from '../memory.js'
import { Templates, type TemplateFunction } from '../templates.js'
import { handlebarsEngine, type HandlebarsEngineOptions, type HandlebarsInstance } from './handlebars.js'

const opened: Application[] = []

afterEach(async () => {
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

async function boot(
  files: Record<string, string | TemplateFunction>,
  options?: HandlebarsEngineOptions,
  instance: HandlebarsInstance = handlebars,
): Promise<Templates> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
    Templating(t => t.add(e => e.engine(handlebarsEngine(instance, options)).loader(memoryLoader(files)))),
  )
  opened.push(app)
  await app.bootstrap()

  return app.container.get(Templates)
}

describe('handlebarsEngine', () => {
  it('renders a template and escapes its data', async () => {
    const templates = await boot({ 'hello.hbs': '<p>{{name}}</p>' })

    expect(await templates.render('hello', { name: '<b>' })).toBe('<p>&lt;b&gt;</p>')
  })

  it('loads the partials through the loader', async () => {
    const templates = await boot(
      { 'page.hbs': '[{{> header}}]', 'partials/header.hbs': 'H:{{name}}' },
      { partials: { header: 'partials/header' } },
    )

    expect(await templates.render('page', { name: 'Ada' })).toBe('[H:Ada]')
  })

  it('uses a partial the loader serves precompiled', async () => {
    const templates = await boot(
      { 'page.hbs': '[{{> header}}]', 'partials/header.hbs': handlebars.compile('P:{{name}}') },
      { partials: { header: 'partials/header' } },
    )

    expect(await templates.render('page', { name: 'Ada' })).toBe('[P:Ada]')
  })

  it('rejects a page whose partial the loader lacks', async () => {
    const templates = await boot(
      { 'page.hbs': '[{{> header}}]', 'partials/header.hbs': 'H:{{name}}' },
      { partials: { header: 'partials/missing' } },
    )

    await expect(templates.render('page')).rejects.toMatchObject({
      code: 'ERR_TEMPLATE_NOT_FOUND',
      template: 'partials/missing',
    })
  })

  it('hands the compile options to Handlebars', async () => {
    const templates = await boot({ 'hello.hbs': '<p>{{name}}</p>' }, { compile: { noEscape: true } })

    expect(await templates.render('hello', { name: '<b>' })).toBe('<p><b></p>')
  })

  it('keeps the helpers of an isolated instance off the shared one', async () => {
    const local = handlebars.create()
    local.registerHelper('shout', (s: string) => s.toUpperCase())
    const templates = await boot({ 'shout.hbs': '{{shout name}}' }, undefined, local)

    expect(await templates.render('shout', { name: 'ada' })).toBe('ADA')
    expect((handlebars.helpers as Record<string, unknown>).shout).toBe(undefined)
  })

  it('compiles files with the hbs extension', () => {
    expect(handlebarsEngine(handlebars).extension).toBe('hbs')
  })
})
