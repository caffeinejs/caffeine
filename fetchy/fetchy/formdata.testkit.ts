/** An object with the tag and the members of a File that is not an instance of the global Blob. */
export class OtherFile {
  readonly type = 'application/pdf'
  readonly size = 8

  constructor(readonly name: string) {}

  get [Symbol.toStringTag](): string {
    return 'File'
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.resolve(new TextEncoder().encode('%PDF-1.7').buffer)
  }
}

/** An object with the tag of a Blob that is not an instance of the global Blob. */
export class OtherBlob {
  readonly type = 'application/pdf'
  readonly size = 8

  get [Symbol.toStringTag](): string {
    return 'Blob'
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.resolve(new TextEncoder().encode('%PDF-1.7').buffer)
  }
}

/** A FormData-compatible object that is not an instance of the global class. */
export class OtherFormData {
  #entries: [string, unknown][] = []

  get [Symbol.toStringTag](): string {
    return 'FormData'
  }

  append(name: string, value: unknown): void {
    this.#entries.push([name, value])
  }

  delete(name: string): void {
    this.#entries = this.#entries.filter(([entry]) => entry !== name)
  }

  get(name: string): unknown {
    return this.#entries.find(([entry]) => entry === name)?.[1] ?? null
  }

  getAll(name: string): unknown[] {
    return this.#entries.filter(([entry]) => entry === name).map(([, value]) => value)
  }

  has(name: string): boolean {
    return this.#entries.some(([entry]) => entry === name)
  }

  set(name: string, value: unknown): void {
    this.delete(name)
    this.append(name, value)
  }

  [Symbol.iterator](): IterableIterator<[string, unknown]> {
    return this.#entries[Symbol.iterator]()
  }
}
