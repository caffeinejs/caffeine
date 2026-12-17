import { caffeine } from '@caffeinejs/vite/plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    react(),
    caffeine({
      client: 'web/shell/entry-client.tsx',
      server: 'web/shell/entry-server.tsx',
      styles: ['web/styles.css'],
    }),
  ],
  // The tests build into a directory of their own, so they never replace the files a running server serves.
  build: { outDir: process.env.REACT_SSR_OUT_DIR ?? 'dist' },
})
