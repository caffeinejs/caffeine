import type { TemplateEngine } from '../templates.js'

export interface HandlebarsTemplate {
  (context: unknown, options?: { partials?: Record<string, HandlebarsTemplate | string> }): string
}

/** What `handlebarsEngine` needs of Handlebars: the module itself, or an isolated `handlebars.create()`. */
export interface HandlebarsInstance {
  compile(input: string, options?: object): HandlebarsTemplate
}

export interface HandlebarsEngineOptions {
  /** The template each partial name stands for, such as `{ header: 'partials/header' }`. */
  partials?: Readonly<Record<string, string>>
  /** Handed to `compile`, such as `{ strict: true }`. */
  compile?: object
}

/** Compiles `.hbs` sources with the given Handlebars instance. */
export function handlebarsEngine(handlebars: HandlebarsInstance, options?: HandlebarsEngineOptions): TemplateEngine {
  return {
    extension: 'hbs',
    async compile(source, ctx) {
      const page = handlebars.compile(source, options?.compile)
      if (options?.partials === undefined) {
        return data => page(data)
      }

      const partials: Record<string, HandlebarsTemplate> = {}
      for (const [partial, templateName] of Object.entries(options.partials)) {
        const loaded = await ctx.load(templateName)
        partials[partial] =
          typeof loaded === 'function'
            ? (loaded as unknown as HandlebarsTemplate)
            : handlebars.compile(loaded.source, options.compile)
      }

      return data => page(data, { partials })
    },
  }
}
