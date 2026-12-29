import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

import { MiB } from '@caffeinejs/std/bytes'

/**
 * Hashes and verifies passwords. The class is also the key to bind another implementation under, in place of
 * {@link ScryptPasswordHasher}.
 */
export abstract class PasswordHasher {
  /** Hash a plaintext password into a self-describing encoded string (salt + params embedded). */
  abstract hash(password: string): Promise<string>

  /**
   * Verifies a password against an encoded hash, returning `false` for one it cannot read. Take as long over an
   * unreadable hash as over a wrong password: the time would tell which accounts have no usable password.
   */
  abstract verify(password: string, encoded: string): Promise<boolean>

  /**
   * Whether a password should be hashed again because its encoded hash was not made with this hasher's current
   * settings.
   */
  abstract needsRehash(encoded: string): boolean
}

export interface ScryptParams {
  /** CPU/memory cost, a power of two. Default 2^15. */
  N: number
  /** Block size. Default 8. */
  r: number
  /** Parallelization. Default 3. */
  p: number
  /** Derived key length in bytes. Default 32. */
  keylen: number
}

// One of the configurations OWASP lists as equivalent to its scrypt minimum (N=2^17, r=8, p=1): the same work for
// an attacker, a quarter of the memory per hash, which is what bounds how many sign-ins a process can take at once.
const DEFAULT_PARAMS: ScryptParams = { N: 32768, r: 8, p: 3, keylen: 32 }
const SALT_BYTES = 16

// The parameters of a stored hash are read back from storage, and whoever can write there could otherwise make one
// sign-in attempt allocate without limit. These are well past anything a deployment would choose.
const MAX_MEMORY = 512 * MiB
const MAX_P = 16
const MAX_KEYLEN = 128

// Salt for the derivation made over a hash that cannot be read. Its value is of no consequence.
const DECOY_SALT = Buffer.alloc(SALT_BYTES)

/**
 * The default {@link PasswordHasher}, with scrypt. Each hash carries its salt and its parameters, so changing the
 * parameters leaves the stored hashes valid.
 */
export class ScryptPasswordHasher extends PasswordHasher {
  readonly #params: ScryptParams

  constructor(params: Partial<ScryptParams> = {}) {
    super()
    this.#params = { ...DEFAULT_PARAMS, ...params }
  }

  async hash(password: string): Promise<string> {
    const { N, r, p } = this.#params
    const salt = randomBytes(SALT_BYTES)
    const derived = await this.#derive(password, salt, this.#params)
    return `$scrypt$n=${N},r=${r},p=${p}$${salt.toString('base64')}$${derived.toString('base64')}`
  }

  async verify(password: string, encoded: string): Promise<boolean> {
    const parsed = this.#parse(encoded)
    if (parsed === null) {
      return this.#refuseSlowly(password)
    }

    const { params, salt, hash } = parsed
    let derived: Buffer
    try {
      derived = await this.#derive(password, salt, params)
    } catch {
      // scrypt refuses parameters it does not like before doing any work, so this is the fast way out unless the
      // work is done here.
      return this.#refuseSlowly(password)
    }

    return derived.length === hash.length && timingSafeEqual(derived, hash)
  }

  /** Refuses after one derivation with this hasher's own settings, which is what refusing a wrong password costs. */
  async #refuseSlowly(password: string): Promise<false> {
    await this.#derive(password, DECOY_SALT, this.#params).catch(() => undefined)

    return false
  }

  needsRehash(encoded: string): boolean {
    const parsed = this.#parse(encoded)
    if (parsed === null) {
      return true
    }

    const { params } = parsed
    return (
      params.N !== this.#params.N ||
      params.r !== this.#params.r ||
      params.p !== this.#params.p ||
      params.keylen !== this.#params.keylen
    )
  }

  #derive(password: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
    const { N, r, p, keylen } = params
    // scrypt needs roughly 128 * N * r bytes; the default maxmem (32 MiB) is too small for N=2^15,
    // so give it headroom rather than letting the call throw.
    const maxmem = 256 * N * r
    return new Promise((resolve, reject) => {
      scrypt(password, salt, keylen, { N, r, p, maxmem }, (err, dk) => {
        if (err) {
          reject(err)
        } else {
          resolve(dk)
        }
      })
    })
  }

  #parse(encoded: string): { params: ScryptParams; salt: Buffer; hash: Buffer } | null {
    // $scrypt$n=<N>,r=<r>,p=<p>$<saltB64>$<hashB64>
    const parts = encoded.split('$')
    if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'scrypt') {
      return null
    }

    const paramMatch = /^n=(\d+),r=(\d+),p=(\d+)$/.exec(parts[2])
    if (paramMatch === null) {
      return null
    }

    const salt = Buffer.from(parts[3], 'base64')
    const hash = Buffer.from(parts[4], 'base64')
    if (salt.length === 0 || hash.length === 0 || hash.length > MAX_KEYLEN) {
      return null
    }

    const [N, r, p] = [Number(paramMatch[1]), Number(paramMatch[2]), Number(paramMatch[3])]
    if (N < 2 || r < 1 || p < 1 || p > MAX_P || 128 * N * r > MAX_MEMORY) {
      return null
    }

    // The cost is a power of two or scrypt refuses it. Tested after the bound on memory, which is what keeps N
    // within the 32 bits the test works on.
    if ((N & (N - 1)) !== 0) {
      return null
    }

    return { params: { N, r, p, keylen: hash.length }, salt, hash }
  }
}
