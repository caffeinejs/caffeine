import { LineCounter, parseAllDocuments, type YAMLError } from 'yaml'

import { configDocuments, FileConfigSource, type FileConfigSourceOptions } from '../file/file.js'

/**
 * Configuration from a YAML file, layered by profile as any {@link FileConfigSource} is. Each document of the file is a
 * layer, and a later one wins.
 */
export class YAMLConfigSource extends FileConfigSource {
  constructor(path: string, options: FileConfigSourceOptions = {}) {
    super(path, parseYAML, options)
  }
}

function parseYAML(text: string): Record<string, unknown> {
  const lineCounter = new LineCounter()
  const documents = parseAllDocuments(text, { merge: true, lineCounter, prettyErrors: false })

  for (const document of documents) {
    const problem: YAMLError | undefined = document.errors[0] ?? document.warnings[0]
    if (problem !== undefined) {
      const { line, col } = lineCounter.linePos(problem.pos[0])
      throw new Error(`${problem.message} at line ${line}, column ${col}`)
    }
  }

  return configDocuments(documents.map(document => document.toJS() as unknown))
}
