import { caffeineStatic } from '@caffeinejs/vite/plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The tests build into a directory of their own, so they never replace the files a running server serves.
const out = process.env.REACT_SSR_OUT_DIR ?? 'dist'

export default defineConfig({
  appType: 'custom',
  plugins: [react(), caffeineStatic()],
  // The shop's pages load Vite's modules from another port. No other site on this machine may read them.
  server: { cors: { origin: ['http://127.0.0.1:9030', 'http://localhost:9030'] } },
  environments: {
    client: {
      build: {
        outDir: `${out}/client`,
        manifest: true,
        // The stylesheet is an entry of its own: the document links it, so it has a URL in development too.
        rolldownOptions: { input: ['web/shell/entry-client.tsx', 'web/styles.css'] },
      },
    },
    ssr: { build: { outDir: `${out}/server`, rolldownOptions: { input: 'web/shell/entry-server.tsx' } } },
  },
})
