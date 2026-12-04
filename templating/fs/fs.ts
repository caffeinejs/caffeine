import { readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

import { errMessage } from '@caffeinejs/std/err'

import { ErrTemplatingConfiguration } from '../errors.js'
import type { TemplateLoader } from '../templates.js'

/** Reads templates from disk, searching `root` in order; the first that has the file wins. Symlinks are followed. */
export function fileLoader(root: string | readonly string[]): TemplateLoader {
  const given = typeof root === 'string' ? [root] : root
  if (given.length === 0 || given.includes('')) {
    throw new ErrTemplatingConfiguration(
      errMessage(`Cannot create a file loader: ${given.length === 0 ? 'no root was given' : 'a root is empty'}`)
        .solutions('Pass the template directory, such as fileLoader("views")')
        .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
        .build(),
    )
  }

  const roots = given.map(r => {
    const resolved = resolve(r)
    return { root: resolved, prefix: resolved.endsWith(sep) ? resolved : resolved + sep }
  })

  return {
    async load(name) {
      for (const { root: dir, prefix } of roots) {
        const file = join(dir, name)
        if (!file.startsWith(prefix)) {
          continue
        }

        try {
          return { source: await readFile(file, 'utf8'), filename: file }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') {
            throw error
          }
        }
      }

      return undefined
    },
  }
}
