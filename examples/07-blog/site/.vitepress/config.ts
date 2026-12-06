import { defineConfig, type UserConfig } from 'vitepress'
import LLMsTxt from 'vitepress-plugin-llms'

// The plugin types against the hoisted `vite`, not the one VitePress bundles: same runtime shape, different type identity.
type VitePressPluginOption = NonNullable<NonNullable<UserConfig['vite']>['plugins']>[number]

export default defineConfig({
  title: 'Caffeine Blog',
  description: 'A VitePress blog served by Caffeine, as HTML and as Markdown',
  // Links read `/posts/hello-caffeine`: the one URL Caffeine negotiates between the `.html` and the `.md`.
  cleanUrls: true,
  vite: {
    // Writes `posts/<name>.md` next to each `posts/<name>.html`, plus `llms.txt` and `llms-full.txt`.
    plugins: [LLMsTxt() as unknown as VitePressPluginOption],
  },
})
