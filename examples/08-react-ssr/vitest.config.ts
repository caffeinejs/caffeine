import swc from 'unplugin-swc'
import { defineConfig } from 'vitest/config'

// Vitest project for the 08-react-ssr example, so its specs run in the root `npm test`. `globalSetup` builds the front
// end from the current sources: the specs serve the real client build and render with the real server one.
export default defineConfig({
  plugins: [
    swc.vite({
      // Vite already applied the dist file's source map; SWC must not apply it again.
      inputSourceMap: false,
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { decoratorVersion: '2022-03' },
        target: 'es2022',
      },
    }),
  ],
  oxc: false,
  test: {
    name: 'example-react-ssr',
    globalSetup: ['./vitest.globalsetup.ts'],
    include: ['src/**/*.test.ts', 'web/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
  },
})
