import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { Templating } from './feature.js'
import { memoryLoader } from './memory.js'
import { Templates, type TemplateEngine } from './templates.js'

const opened: Application[] = []

afterEach(async () => {
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

function textEngine(counter = { compiles: 0 }): TemplateEngine {
  return {
    extension: 'txt',
    compile: source => {
      counter.compiles++
      return data => source.replace(/\{(\w+)\}/g, (_, key: string) => String(data[key] ?? ''))
    },
  }
}

describe('Templating', () => {
  it('binds Templates, which renders with the installed engine', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      Templating(t => t.add(e => e.engine(textEngine()).loader(memoryLoader({ 'hello.txt': 'Hi {who}' })))),
    )
    opened.push(app)
    await app.bootstrap()

    const templates = app.container.get(Templates)

    expect(templates).toBeInstanceOf(Templates)
    expect(await templates.render('hello', { who: 'A' })).toBe('Hi A')
  })
})
