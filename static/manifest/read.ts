import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { ErrStaticManifest, MANIFEST_FILE, parseManifest, REBUILD_SOLUTIONS, type StaticManifest } from './manifest.js'

/**
 * Reads and checks `<root>/static.manifest.json`. It does not check that the files it lists exist.
 *
 * @throws {@link ErrStaticManifest} when the manifest is missing, unreadable or invalid
 */
export async function readManifest(root: string): Promise<StaticManifest> {
  let text: string

  try {
    text = await readFile(join(root, MANIFEST_FILE), 'utf8')
  } catch (err) {
    const detail =
      (err as NodeJS.ErrnoException).code === 'ENOENT'
        ? `${MANIFEST_FILE} is missing`
        : `${MANIFEST_FILE} cannot be read`
    throw new ErrStaticManifest(root, detail, ...REBUILD_SOLUTIONS)
  }

  return parseManifest(text, root)
}
