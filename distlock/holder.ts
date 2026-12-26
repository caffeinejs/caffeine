import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'

/** How a backend names the holder of a key in its store. */
export interface HolderNameOptions {
  /**
   * Returns the name in front of each holder id, which is what the store keeps for a held key: `<name>:<random part>`.
   * Defaults to the host name and the process id, such as `api-7f9c:41`. `''` leaves only the random part.
   *
   * It runs in the async context of the call that asks for the lock, so it can name the job or the request, and it can
   * run for every attempt. ASCII letters, digits, `.`, `_`, `-` and `:` are kept, every other character becomes `-`,
   * and the name is cut to 100 characters. When it throws, the call rejects with that error and takes no key.
   *
   * Everybody who can read the store sees the name, so put no personal data in it. The format of the id is for people
   * to read and may change: parse nothing from it.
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
