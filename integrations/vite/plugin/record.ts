import type { Manifest } from 'vite'

import type { FrontEndBuild, FrontEndEntries } from '../contract.js'

/** What a page loads, from Vite's manifest: `base` followed by each file. */
export function recordOf(
  manifest: Manifest,
  entries: Pick<FrontEndEntries, 'client' | 'styles'>,
  base: string,
): FrontEndBuild {
  const entry = manifest[entries.client]!
  // The chunks the entry imports, each after those it imports.
  const chunks: string[] = []
  const seen = new Set([entries.client])
  const walk = (key: string): void => {
    for (const imported of manifest[key]!.imports ?? []) {
      if (!seen.has(imported)) {
        seen.add(imported)
        walk(imported)
        chunks.push(imported)
      }
    }
  }
  walk(entries.client)

  const styles = new Set([
    ...entries.styles.map(style => manifest[style]!.file),
    ...chunks.flatMap(key => manifest[key]!.css ?? []),
    ...(entry.css ?? []),
  ])

  return {
    base,
    scripts: [base + entry.file],
    preloads: chunks.map(key => base + manifest[key]!.file),
    styles: [...styles].map(file => base + file),
  }
}
