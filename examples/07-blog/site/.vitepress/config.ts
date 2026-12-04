import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { defineConfig, type HeadConfig } from 'vitepress'
import llmstxt from 'vitepress-plugin-llms'

import { reloadScript } from './reload.js'

// `npm run dev` builds with BLOG_DEV=1 (`nodemon.json`). Each such build gets one id: it is written into every page
// and into `build-id.txt`, and the page reloads itself once the served id changes (`reload.ts`). A production build
// carries neither.
const dev = process.env.BLOG_DEV === '1'
const buildId = String(Date.now())

const head: HeadConfig[] = dev ? [['script', {}, reloadScript(buildId)]] : []

export default defineConfig({
  title: 'Caffeine Blog',
  description: 'A VitePress blog served by Caffeine, as HTML and as Markdown',
  // Links read `/posts/hello-caffeine`: the one URL Caffeine negotiates between the `.html` and the `.md`.
  cleanUrls: true,
  head,
  vite: {
    // Writes `posts/<name>.md` next to each `posts/<name>.html`, plus `llms.txt` and `llms-full.txt`.
    plugins: [llmstxt()],
  },
  async buildEnd(siteConfig) {
    if (dev) {
      await writeFile(join(siteConfig.outDir, 'build-id.txt'), buildId)
    }
  },
})
