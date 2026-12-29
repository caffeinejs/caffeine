import type { TemplateFunction, TemplateLoader } from './templates.js'

/**
 * Serves templates held in memory. A key is the full name of a template, extension included, such as `'welcome.hbs'`.
 */
export function memoryLoader(templates: Readonly<Record<string, string | TemplateFunction>>): TemplateLoader {
  const copy = { ...templates }

  return {
    load(name) {
      if (!Object.hasOwn(copy, name)) {
        return undefined
      }

      const template = copy[name]!
      return typeof template === 'string' ? { source: template, filename: name } : template
    },
  }
}
