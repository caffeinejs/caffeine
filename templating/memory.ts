import type { TemplateFunction, TemplateLoader } from './templates.js'

/**
 * Serves templates held in memory, keyed by the name the core asks for, extension included (`'welcome.hbs'`): a
 * source to compile, or a precompiled function.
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
