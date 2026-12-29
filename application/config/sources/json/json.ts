import { FileConfigSource, type FileConfigSourceOptions } from '../file/index.js'

/**
 * Configuration from a JSON file. For another format, such as JSON5 or TOML, hand a {@link FileConfigSource} its parse
 * function.
 */
export class JSONConfigSource extends FileConfigSource {
  constructor(path: string, options: FileConfigSourceOptions = {}) {
    super(path, text => JSON.parse(text) as Record<string, unknown>, options)
  }
}
