/** Which `o11y()` records the requests no route matched on each server of an application: the first to ask. */
export class ServerOwners {
  readonly #owners = new Map<string | undefined, object>()

  /** Whether `owner` records them on the server named `server`, `undefined` being the application's own. */
  claim(server: string | undefined, owner: object): boolean {
    const current = this.#owners.get(server)
    if (current === undefined) {
      this.#owners.set(server, owner)
      return true
    }
    return current === owner
  }
}
