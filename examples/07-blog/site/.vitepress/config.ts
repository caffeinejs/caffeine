import { defineConfig } from 'vitepress'
import llmstxt from 'vitepress-plugin-llms'

export default defineConfig({
  title: 'Caffeine Blog',
  description: 'A VitePress blog served by Caffeine, as HTML and as Markdown',
  // Links read `/posts/hello-caffeine`: the one URL Caffeine negotiates between the `.html` and the `.md`.
  cleanUrls: true,
  vite: {
    // Writes `posts/<name>.md` next to each `posts/<name>.html`, plus `llms.txt` and `llms-full.txt`.
    plugins: [llmstxt()],
  },
})
