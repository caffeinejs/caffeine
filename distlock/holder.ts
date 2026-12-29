import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'

/** How a backend names the holder of a key in its store. */
export interface HolderNameOptions {
  /**
   * Returns the name in front of each holder ID, the host name and the process ID by default. Everybody who can read
   * the store sees it, so put no personal data in it.
   */
  holderName?: () => string
}

// Returns what makes the holder ids of one backend. The random part keeps two locks apart whatever their names.
export function holderIDs(options: HolderNameOptions | undefined): () => string {
  const nameOf = options?.holderName ?? processName()

  return () => {
    const name = nameOf()
      .replace(/[^\w.:-]/gu, '-')
      .slice(0, 100)

    return name === '' ? randomUUID() : `${name}:${randomUUID()}`
  }
}

function processName(): () => string {
  const name = `${hostname()
    .replace(/[^\w.-]/gu, '-')
    .slice(0, 63)}:${process.pid}`

  return () => name
}
