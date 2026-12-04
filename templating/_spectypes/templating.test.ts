import { createApplication, newConfiguration, type Application } from '@caffeinejs/application'
import { ErrConfigValidation } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { CaffeineIoC } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { Templating } from '../feature.js'
import { memoryLoader } from '../memory.js'
import { Templates, type TemplateEngine } from '../templates.js'
import { TemplatingConfigSchema } from './templating.js'

const opened: Application[] = []

afterEach(async () => {
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

const appConfigSchema = $t.Object(
  { app: $t.Object({ templating: TemplatingConfigSchema }, { default: {} }) },
  { default: {} },
)

type AppConfig = InferSchema<typeof appConfigSchema>

function textEngine(counter = { compiles: 0 }): TemplateEngine {
  return {
    extension: 'txt',
    compile: source => {
      counter.compiles++
      return data => source.replace(/\{(\w+)\}/g, (_, key: string) => String(data[key] ?? ''))
    },
  }
}

// Boots an application whose configuration tree carries the given templating block, and answers the service.
async function newTemplates(tree: Record<string, unknown>, counter: { compiles: number }): Promise<Templates> {
  const conf = newConfiguration(appConfigSchema)
    .source(new InlineConfigSource({ app: { templating: tree } }))
    .build().config

  const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(
    Templating<AppConfig>((t, { config }) =>
      t.config(config.app.templating).add(e => e.engine(textEngine(counter)).loader(memoryLoader({ 'a.txt': 'A' }))),
    ),
  )
  opened.push(app)
  await app.bootstrap()

  return app.container.get(Templates)
}

describe('templating configuration', () => {
  it('turns the cache off from the configuration tree', async () => {
    const counter = { compiles: 0 }
    const templates = await newTemplates({ cache: false }, counter)

    await templates.render('a')
    await templates.render('a')

    expect(counter.compiles).toBe(2)
  })

  it('refuses a cache size of 0 in the tree', async () => {
    const booting = newTemplates({ cacheSize: 0 }, { compiles: 0 })

    await expect(booting).rejects.toThrow(ErrConfigValidation)
    await expect(booting).rejects.toThrow('app.templating.cacheSize')
  })
})
