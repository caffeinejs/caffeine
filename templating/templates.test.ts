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

async function boot(configure: (t: TemplatingBuilder) => void): Promise<Templates> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(Templating(configure))
  opened.push(app)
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

describe('Templates', () => {
  describe('data and names', () => {
    it('merges the render data over the default context', async () => {
      const templates = await boot(t =>
        t.add(e => e.engine(textEngine()).loader(memoryLoader(files)).defaultContext({ who: 'nobody', site: 'Home' })),
      )

      expect(await templates.render('hello', { who: 'Ada' })).toBe('Hello Ada at Home')
    })

    it('appends no extension to a name that has one', async () => {
      const templates = await boot(t => t.add(e => e.engine(textEngine()).loader(memoryLoader(files))))

      expect(await templates.render('page.html')).toBe('P')
    })

    it('appends the extension set on the engine, with or without its dot', async () => {
      const templates = await boot(t =>
        t.add(e =>
          e
            .engine(textEngine())
            .extension('.tpl')
            .loader(memoryLoader({ 'a.tpl': 'A' })),
        ),
      )

      expect(await templates.render('a')).toBe('A')
    })

    it.each(['', '../x', '/x', 'a//b', 'a/./b', 'a\\b', 'a\0b'])(
      'refuses the name %j before the loader sees it',
      async name => {
        let loads = 0
        const templates = await boot(t =>
          t.add(e =>
            e.engine(textEngine()).loader({
              load: () => {
                loads++
                return { source: 'any', filename: 'any' }
              },
            }),
          ),
        )

        await expect(templates.render(name)).rejects.toMatchObject({ code: 'ERR_TEMPLATE_NOT_FOUND', template: name })
        expect(loads).toBe(0)
      },
    )

    it('rejects a name no template answers', async () => {
      const templates = await boot(t => t.add(e => e.engine(textEngine()).loader(memoryLoader(files))))

      await expect(templates.render('missing')).rejects.toMatchObject({
        code: 'ERR_TEMPLATE_NOT_FOUND',
        template: 'missing',
      })
    })
  })

  describe('layouts', () => {
    const configure = (t: TemplatingBuilder) =>
      t.add(e => e.engine(textEngine()).loader(memoryLoader(files)).layout('layout'))

    it('wraps the page in the engine layout', async () => {
      const templates = await boot(configure)

      expect(await templates.render('hello', { who: 'A', site: 'B' })).toBe('[Hello A at B]')
    })

    it('replaces the engine layout with the one the render names', async () => {
      const templates = await boot(configure)

      expect(await templates.render('hello', { who: 'A', site: 'B' }, { layout: 'alt' })).toBe('<Hello A at B>')
    })

    it('renders no layout for `layout: false`', async () => {
      const templates = await boot(configure)

      expect(await templates.render('hello', { who: 'A', site: 'B' }, { layout: false })).toBe('Hello A at B')
    })
  })

  describe('engines', () => {
    const mail = (t: TemplatingBuilder) =>
      t.add('mail', e => e.engine(textEngine()).loader(memoryLoader({ 'hello.txt': 'Mail {who}' })))

    it('renders with the engine the render names', async () => {
      const templates = await boot(t => {
        t.add(e => e.engine(textEngine()).loader(memoryLoader(files)))
        mail(t)
      })

      expect(await templates.render('hello', { who: 'A' }, { engine: 'mail' })).toBe('Mail A')
    })

    it('rejects an engine nobody added', async () => {
      const templates = await boot(t => t.add(e => e.engine(textEngine()).loader(memoryLoader(files))))

      await expect(templates.render('hello', {}, { engine: 'nope' })).rejects.toMatchObject({
        code: 'ERR_TEMPLATING_CONFIGURATION',
      })
    })

    it('rejects a render that names no engine when there is no default one', async () => {
      const templates = await boot(mail)

      await expect(templates.render('hello')).rejects.toMatchObject({ code: 'ERR_TEMPLATING_CONFIGURATION' })
      await expect(templates.renderSource('x')).rejects.toMatchObject({ code: 'ERR_TEMPLATING_CONFIGURATION' })
    })

    it('renders a precompiled function from an engine-less registration', async () => {
      const templates = await boot(t => t.add(e => e.loader(memoryLoader({ f: d => `F${String(d.n)}` }))))

      expect(await templates.render('f', { n: 1 })).toBe('F1')
    })

    it('rejects a source an engine-less registration cannot compile', async () => {
      const templates = await boot(t => t.add(e => e.loader(memoryLoader({ s: 'src' }))))

      await expect(templates.render('s')).rejects.toMatchObject({ code: 'ERR_TEMPLATING_CONFIGURATION' })
    })

    it('rejects a named render with no loader, and still renders a source', async () => {
      const templates = await boot(t => t.add(e => e.engine(textEngine())))

      await expect(templates.render('hello')).rejects.toMatchObject({ code: 'ERR_TEMPLATING_CONFIGURATION' })
      expect(await templates.renderSource('Hi {who}', { who: 'A' })).toBe('Hi A')
    })
  })

  describe('async functions and transform', () => {
    it('awaits an async precompiled function', async () => {
      const templates = await boot(t => t.add(e => e.loader(memoryLoader({ f: async d => `F${String(d.n)}` }))))

      expect(await templates.render('f', { n: 2 })).toBe('F2')
    })

    it('transforms the output after the layout, unless the render opts out', async () => {
      const templates = await boot(t =>
        t.add(e =>
          e
            .engine(textEngine())
            .loader(memoryLoader({ ...files, 'layout.txt': 'l[{body}]' }))
            .layout('layout')
            .transform(s => s.toUpperCase()),
        ),
      )

      expect(await templates.render('hello', { who: 'a', site: 'b' })).toBe('L[HELLO A AT B]')
      expect(await templates.render('hello', { who: 'a', site: 'b' }, { transform: false })).toBe('l[Hello a at b]')
    })
  })

  describe('cache', () => {
    it('compiles once across renders, and again after clearCache()', async () => {
      const counter = { compiles: 0 }
      const templates = await boot(t => t.add(e => e.engine(textEngine(counter)).loader(memoryLoader(files))))

      await templates.render('hello')
      await templates.render('hello')
      expect(counter.compiles).toBe(1)

      templates.clearCache()
      await templates.render('hello')
      expect(counter.compiles).toBe(2)
    })

    it('reads the template again on every render when the cache is off', async () => {
      const counter = { compiles: 0 }
      let current = 'one'
      const templates = await boot(t =>
        t
          .cache(false)
          .add(e => e.engine(textEngine(counter)).loader({ load: () => ({ source: current, filename: 'x' }) })),
      )

      const first = await templates.render('hello')
      current = 'two'
      const second = await templates.render('hello')

      expect([first, second]).toEqual(['one', 'two'])
      expect(counter.compiles).toBe(2)
    })

    it('shares one compile between concurrent renders', async () => {
      const counter = { compiles: 0 }
      const templates = await boot(t => t.add(e => e.engine(textEngine(counter)).loader(memoryLoader(files))))

      await Promise.all([templates.render('hello'), templates.render('hello')])

      expect(counter.compiles).toBe(1)
    })

    it('does not keep a compile that failed', async () => {
      let calls = 0
      const engine: TemplateEngine = {
        extension: 'txt',
        compile: (source, ctx) => {
          if (calls++ === 0) {
            throw new Error('boom')
          }

          return textEngine().compile(source, ctx)
        },
      }
      const templates = await boot(t => t.add(e => e.engine(engine).loader(memoryLoader(files))))

      await expect(templates.render('hello')).rejects.toThrow('boom')
      expect(await templates.render('hello')).toBe('Hello  at ')
    })

    it('keeps the compile that replaced a failing one cleared from the cache while it was pending', async () => {
      let release!: () => void
      const held = new Promise<void>(resolve => {
        release = resolve
      })
      let loads = 0
      const engine: TemplateEngine = {
        extension: 'txt',
        compile: async (source, ctx) => {
          if (source === 'fail') {
            await held
            throw new Error('boom')
          }

          return textEngine().compile(source, ctx)
        },
      }
      const templates = await boot(t =>
        t.add(e => e.engine(engine).loader({ load: () => ({ source: loads++ === 0 ? 'fail' : 'ok', filename: 'x' }) })),
      )

      const failing = templates.render('hello')
      templates.clearCache()
      expect(await templates.render('hello')).toBe('ok')

      release()
      await expect(failing).rejects.toThrow('boom')

      expect(await templates.render('hello')).toBe('ok')
      expect(loads).toBe(2)
    })

    it('evicts the least recently used template once the cache is full', async () => {
      const counter = { compiles: 0 }
      const templates = await boot(t =>
        t.cacheSize(1).add(e => e.engine(textEngine(counter)).loader(memoryLoader({ 'a.txt': 'a', 'b.txt': 'b' }))),
      )

      await templates.render('a')
      await templates.render('b')
      await templates.render('a')

      expect(counter.compiles).toBe(3)
    })

    it('keeps a template that was used since a later one was cached', async () => {
      const counter = { compiles: 0 }
      const templates = await boot(t =>
        t
          .cacheSize(2)
          .add(e => e.engine(textEngine(counter)).loader(memoryLoader({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' }))),
      )

      for (const name of ['a', 'b', 'a', 'c', 'a']) {
        await templates.render(name)
      }

      expect(counter.compiles).toBe(3)
    })

    it('renders a named template even when a source of its file name is already cached', async () => {
      const templates = await boot(t => t.add(e => e.engine(textEngine()).loader(memoryLoader(files))))

      expect(await templates.renderSource('hello.txt')).toBe('hello.txt')
      expect(await templates.render('hello', { who: 'A', site: 'B' })).toBe('Hello A at B')
    })

    it('caches a source and its layout separately from named templates', async () => {
      const counter = { compiles: 0 }
      const templates = await boot(t =>
        t.add(e => e.engine(textEngine(counter)).loader(memoryLoader(files)).layout('layout')),
      )

      expect(await templates.renderSource('Hi {who}', { who: 'A' })).toBe('[Hi A]')
      await templates.renderSource('Hi {who}', { who: 'A' })

      expect(counter.compiles).toBe(2)
    })
  })
})
