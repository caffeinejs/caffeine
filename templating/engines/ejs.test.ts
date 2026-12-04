import { fileURLToPath } from 'node:url'

import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import ejs from 'ejs'
import { afterEach, describe, expect, it } from 'vitest'

import { Templating } from '../feature.js'
import { fileLoader } from '../fs/fs.js'
import { memoryLoader } from '../memory.js'
import { Templates, type TemplateLoader } from '../templates.js'
import { ejsEngine, type EJSEngineOptions } from './ejs.js'

const opened: Application[] = []

afterEach(async () => {
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

async function boot(loader: TemplateLoader, options?: EJSEngineOptions): Promise<Templates> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
    Templating(t => t.add(e => e.engine(ejsEngine(ejs, options)).loader(loader))),
  )
  opened.push(app)
  await app.bootstrap()

  return app.container.get(Templates)
}

describe('ejsEngine', () => {
  it('renders a template and escapes its data', async () => {
    const templates = await boot(memoryLoader({ 'hello.ejs': '<p><%= name %></p>' }))

    expect(await templates.render('hello', { name: '<b>' })).toBe('<p>&lt;b&gt;</p>')
  })

  it('resolves include() against the file it was loaded from', async () => {
    const templates = await boot(fileLoader(fileURLToPath(new URL('./_testdata/ejs', import.meta.url))))

    expect(await templates.render('page', { name: 'Ada' })).toBe('<main><p>Ada</p>\n</main>\n')
  })

  it('renders a template source, which has no file name', async () => {
    const templates = await boot(memoryLoader({}))

    expect(await templates.renderSource('<p><%= name %></p>', { name: 'Ada' })).toBe('<p>Ada</p>')
  })

  it('renders an async template when EJS is told to compile one', async () => {
    const templates = await boot(memoryLoader({ 'wait.ejs': '<%= await Promise.resolve(name) %>' }), {
      async: true,
    })

    expect(await templates.render('wait', { name: 'Ada' })).toBe('Ada')
  })
})
