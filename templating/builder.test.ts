import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import type { TemplatingBuilder } from './builder.js'
import { Templating } from './feature.js'
import { memoryLoader } from './memory.js'
import { Templates, type TemplateEngine } from './templates.js'

const opened: Application[] = []

afterEach(async () => {
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

function newApp(configure: (t: TemplatingBuilder) => void): Application {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(Templating(configure))
  opened.push(app)

  return app
}

async function boot(configure: (t: TemplatingBuilder) => void): Promise<Templates> {
  const app = newApp(configure)
  await app.bootstrap()

  return app.container.get(Templates)
}

function textEngine(counter = { compiles: 0 }): TemplateEngine {
  return {
    extension: 'txt',
    compile: source => {
      counter.compiles++
      return data => source.replace(/\{(\w+)\}/g, (_, key: string) => String(data[key] ?? ''))
    },
  }
}

const files = {
  'hello.txt': 'Hello {who} at {site}',
  'page.html': 'P',
  'layout.txt': '[{body}]',
  'alt.txt': '<{body}>',
}

describe('TemplatingBuilder', () => {
  describe('refuses at bootstrap', () => {
    it.each<[string, (t: TemplatingBuilder) => void, string]>([
      ['no engine added', () => {}, 'ERR_TEMPLATING_CONFIGURATION'],
      [
        'two default engines',
        t => t.add(e => e.engine(textEngine())).add(e => e.engine(textEngine())),
        'ERR_TEMPLATING_CONFIGURATION',
      ],
      [
        'two engines of one name',
        t => t.add('mail', e => e.engine(textEngine())).add('mail', e => e.engine(textEngine())),
        'ERR_TEMPLATING_CONFIGURATION',
      ],
      ['an empty name', t => t.add('', e => e.engine(textEngine())), 'ERR_TEMPLATING_CONFIGURATION'],
      [
        'an engine with neither an engine nor a loader',
        t => t.add(e => e.layout('layout')),
        'ERR_TEMPLATING_CONFIGURATION',
      ],
      [
        'a layout with no loader',
        t => t.add(e => e.engine(textEngine()).layout('layout')),
        'ERR_TEMPLATING_CONFIGURATION',
      ],
      [
        'a layout the loader lacks',
        t =>
          t.add(e =>
            e
              .engine(textEngine())
              .loader(memoryLoader({ 'hello.txt': 'H' }))
              .layout('layout'),
          ),
        'ERR_TEMPLATE_NOT_FOUND',
      ],
      ['a cache size of 0', t => t.cacheSize(0).add(e => e.engine(textEngine())), 'ERR_TEMPLATING_CONFIGURATION'],
      [
        'a cache size that is not whole',
        t => t.cacheSize(1.5).add(e => e.engine(textEngine())),
        'ERR_TEMPLATING_CONFIGURATION',
      ],
      ['an empty extension', t => t.add(e => e.engine(textEngine()).extension('')), 'ERR_TEMPLATING_CONFIGURATION'],
      [
        'an extension that is only a dot',
        t => t.add(e => e.engine(textEngine()).extension('.')),
        'ERR_TEMPLATING_CONFIGURATION',
      ],
    ])('%s', async (_, configure, code) => {
      await expect(newApp(configure).bootstrap()).rejects.toMatchObject({ code })
    })
  })

  describe('configuration', () => {
    it('turns the cache off from config({ cache: false })', async () => {
      const counter = { compiles: 0 }
      const templates = await boot(t =>
        t.config({ cache: false }).add(e => e.engine(textEngine(counter)).loader(memoryLoader(files))),
      )

      await templates.render('hello')
      await templates.render('hello')

      expect(counter.compiles).toBe(2)
    })

    it('lets a setter win over config(...)', async () => {
      const counter = { compiles: 0 }
      const templates = await boot(t =>
        t
          .cache(true)
          .config({ cache: false })
          .add(e => e.engine(textEngine(counter)).loader(memoryLoader(files))),
      )

      await templates.render('hello')
      await templates.render('hello')

      expect(counter.compiles).toBe(1)
    })

    it('takes the cache size from config({ cacheSize })', async () => {
      const counter = { compiles: 0 }
      const templates = await boot(t =>
        t
          .config({ cacheSize: 1 })
          .add(e => e.engine(textEngine(counter)).loader(memoryLoader({ 'a.txt': 'a', 'b.txt': 'b' }))),
      )

      await templates.render('a')
      await templates.render('b')
      await templates.render('a')

      expect(counter.compiles).toBe(3)
    })
  })
})
