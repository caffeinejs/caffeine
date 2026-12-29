import type { TemplateEngine } from '../templates.js'

/** What `ejsEngine` needs of EJS: the module itself (`import ejs from 'ejs'`). */
export interface EJSModule {
  compile(template: string, options?: object): (data?: Record<string, unknown>) => string | Promise<string>
}

/** Handed to `ejs.compile`, such as `{ async: true }`. */
export type EJSEngineOptions = object

/** Compiles `.ejs` sources with the given EJS module. */
export function ejsEngine(ejs: EJSModule, options?: EJSEngineOptions): TemplateEngine {
  return {
    extension: 'ejs',
    compile: (source, ctx) =>
      ejs.compile(source, ctx.filename === undefined ? { ...options } : { ...options, filename: ctx.filename }),
  }
}
