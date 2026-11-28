import swc from 'unplugin-swc'
import { configDefaults, defineConfig } from 'vitest/config'

export const plugins = [
  swc.vite({
    // Vite already applied the dist file's source map; SWC must not apply it again.
    inputSourceMap: false,
    jsc: {
      parser: { syntax: 'typescript', decorators: true },
      transform: { decoratorVersion: '2023-11' },
      target: 'es2022',
    },
  }),
]

export default defineConfig({
  plugins,
  // @ts-expect-error — oxc is an experimental Vitest option not yet in Vite's types
  oxc: false,
  test: {
    name: 'fetchy',
    pool: 'threads',
    include: ['**/*.test.ts'],
    exclude: [...configDefaults.exclude, '**/*.browser.test.ts'],
    environment: 'node',
    passWithNoTests: true,
  },
})
