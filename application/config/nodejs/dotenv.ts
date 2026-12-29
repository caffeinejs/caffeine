import { accessSync, constants } from 'node:fs'

/**
 * A dotenv loader for `.dotEnv(...)`, on `process.loadEnvFile`. It skips a file that is not there, and throws on one it
 * cannot read.
 */
export function loadEnvFiles(filenames: readonly string[]): void {
  for (const filename of filenames) {
    try {
      // `process.loadEnvFile` reports a file it may not read as missing: only this tells the two apart.
      accessSync(filename, constants.R_OK)
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') {
        continue
      }
      throw error
    }

    process.loadEnvFile(filename)
  }
}
