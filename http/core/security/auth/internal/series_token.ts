import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

// Durable, rotating, server-side-revocable credentials: the cookie scheme's remember-me and the bearer
// refresh-token grant. The `series` is an opaque lookup key; the `token` is the bearer secret, rotated on every use,
// and only its hash is ever stored.

/**
 * A rotating credential held server-side, addressed by its `series`. It holds the hash of the token, never the token.
 */
export interface SeriesTokenRecord {
  /** Opaque lookup key of this credential. */
  series: string
  /** The user's `sub`. The index {@link SeriesTokenStore.removeBySubject} revokes by. */
  subject: string
  /** `sha256` of the current token, base64url. Replaced on every use. */
  tokenHash: string
  /** When the credential stops being accepted if it is not used again, epoch seconds. Pushed back by every use. */
  expiresAt: number
  /** When the series was first issued, epoch seconds. An absolute lifetime is measured from it. */
  createdAt: number
  /**
   * `sha256` of the token this series held before the most recent rotation. Absent on a series that has never rotated.
   */
  previousTokenHash?: string
  /** When {@link previousTokenHash} was superseded, epoch seconds. */
  rotatedAt?: number
  /** The `securityStamp` of the user the series was issued for, when its principal carried one. */
  securityStamp?: string
}

/** What one rotation writes. */
export interface SeriesTokenRotation {
  tokenHash: string
  previousTokenHash: string
  rotatedAt: number
  expiresAt: number
}

/**
 * Keeps rotating credentials server-side, in storage every instance of the application shares. Return every field of a
 * record as it was stored, `securityStamp` included: a restore or a refresh relies on it.
 */
export interface SeriesTokenStore {
  /** Persists a freshly minted series. */
  create(record: SeriesTokenRecord): Promise<void> | void

  /** Looks a series up. `null` for an unknown or a revoked one. */
  findBySeries(series: string): Promise<SeriesTokenRecord | null> | SeriesTokenRecord | null

  /**
   * Replaces the token of a series if its hash is still `expectedTokenHash`. Compare and write every field of
   * `rotation` in one atomic step, such as a conditional `UPDATE`: a read and then a write let one token be spent
   * twice.
   *
   * @returns `false` when the series is gone or its token is no longer `expectedTokenHash`.
   */
  rotate(series: string, expectedTokenHash: string, rotation: SeriesTokenRotation): Promise<boolean> | boolean

  /** Revokes one credential: a sign-out, or a detected replay. */
  remove(series: string): Promise<void> | void

  /** Revokes every credential a user holds. Needs a secondary index keyed by subject. */
  removeBySubject(subject: string): Promise<void> | void
}

export interface SeriesTokenPolicy {
  /** How long the credential stays acceptable after its last use, in seconds. */
  idleSeconds: number
  /** How long a series may live from the moment it was issued, however often it is used, with no limit when unset. */
  absoluteSeconds?: number
  /** How long a just-superseded token stays acceptable, in seconds, `0` being strict single use. */
  graceSeconds: number
}

/** Why a presented credential was refused, `replayed` meaning that someone else may hold a copy of it. */
export type SeriesTokenRejection = 'malformed' | 'unknown' | 'expired' | 'replayed'

/** What {@link readSeriesToken} made of a presented credential. */
export type SeriesTokenReading =
  | { status: 'current'; record: SeriesTokenRecord }
  /** A token superseded moments ago by a request that raced this one, good for this request and not to be rotated. */
  | { status: 'superseded'; record: SeriesTokenRecord }
  | { status: 'rejected'; reason: SeriesTokenRejection }

/** Looks a presented `series:token` up and decides what it is, removing a series that is expired or was replayed. */
export async function readSeriesToken(
  store: SeriesTokenStore,
  presented: string,
  policy: SeriesTokenPolicy,
  now = nowSeconds(),
): Promise<SeriesTokenReading> {
  const parsed = parseToken(presented)
  if (parsed === null) {
    return { status: 'rejected', reason: 'malformed' }
  }

  const record = await store.findBySeries(parsed.series)
  if (record === null) {
    return { status: 'rejected', reason: 'unknown' }
  }

  if (isExpired(record, policy, now)) {
    await store.remove(record.series)
    return { status: 'rejected', reason: 'expired' }
  }

  if (tokenMatches(parsed.token, record.tokenHash)) {
    return { status: 'current', record }
  }

  if (withinGrace(parsed.token, record, policy, now)) {
    return { status: 'superseded', record }
  }

  await store.remove(record.series)
  return { status: 'rejected', reason: 'replayed' }
}

/** What {@link rotateSeriesToken} did with a current credential. */
export type SeriesTokenRotated =
  | { status: 'rotated'; token: string; record: SeriesTokenRecord }
  /** Another request rotated first, within the grace window, so this one is good but has no new token to hand out. */
  | { status: 'superseded'; record: SeriesTokenRecord }
  | { status: 'rejected'; reason: 'replayed' }

/**
 * Spends a credential {@link readSeriesToken} found current, unless another request spent it first.
 *
 * @param presented - The same `series:token` that was read.
 */
export async function rotateSeriesToken(
  store: SeriesTokenStore,
  presented: string,
  record: SeriesTokenRecord,
  policy: SeriesTokenPolicy,
  now = nowSeconds(),
): Promise<SeriesTokenRotated> {
  const next = newToken()
  const rotation: SeriesTokenRotation = {
    tokenHash: hashToken(next),
    previousTokenHash: record.tokenHash,
    rotatedAt: now,
    expiresAt: expiryAfter(record, policy, now),
  }

  if (await store.rotate(record.series, record.tokenHash, rotation)) {
    return { status: 'rotated', token: formatToken(record.series, next), record: { ...record, ...rotation } }
  }

  const parsed = parseToken(presented)
  const latest = await store.findBySeries(record.series)

  if (parsed !== null && latest !== null && withinGrace(parsed.token, latest, policy, now)) {
    return { status: 'superseded', record: latest }
  }

  await store.remove(record.series)
  return { status: 'rejected', reason: 'replayed' }
}

/** A freshly issued series for `subject`, and the `series:token` to hand to its holder. */
export function newSeriesToken(
  subject: string,
  policy: SeriesTokenPolicy,
  now = nowSeconds(),
): { record: SeriesTokenRecord; token: string } {
  const series = newSeries()
  const token = newToken()
  const record: SeriesTokenRecord = { series, subject, tokenHash: hashToken(token), createdAt: now, expiresAt: now }

  record.expiresAt = expiryAfter(record, policy, now)

  return { record, token: formatToken(series, token) }
}

/** The idle lifetime from now, cut short by the absolute one when the series has one. */
function expiryAfter(record: SeriesTokenRecord, policy: SeriesTokenPolicy, now: number): number {
  const idle = now + policy.idleSeconds

  return policy.absoluteSeconds === undefined ? idle : Math.min(idle, record.createdAt + policy.absoluteSeconds)
}

function isExpired(record: SeriesTokenRecord, policy: SeriesTokenPolicy, now: number): boolean {
  if (record.expiresAt <= now) {
    return true
  }

  // A record written before series carried their creation time has none to measure from.
  const createdAt = record.createdAt as number | undefined

  return policy.absoluteSeconds !== undefined && createdAt !== undefined && createdAt + policy.absoluteSeconds <= now
}

/** Whether a superseded token is recent enough to be a raced request rather than a replay. */
function withinGrace(token: string, record: SeriesTokenRecord, policy: SeriesTokenPolicy, now: number): boolean {
  // `0` is an off switch, not a zero-width window: time has second granularity, so `elapsed > 0` would still admit
  // a replay landing in the same second as the rotation it follows.
  if (policy.graceSeconds <= 0) {
    return false
  }

  if (record.previousTokenHash === undefined || record.rotatedAt === undefined) {
    return false
  }

  if (now - record.rotatedAt > policy.graceSeconds) {
    return false
  }

  return tokenMatches(token, record.previousTokenHash)
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

/** Opaque series identifier: 128 bits is ample for a lookup key. */
export function newSeries(): string {
  return randomBytes(16).toString('base64url')
}

/** Bearer secret token: 256 bits. */
export function newToken(): string {
  return randomBytes(32).toString('base64url')
}

/** Hashes a token for storage, for which a fast hash is enough because the token is random. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url')
}

/** Constant-time compare of a presented token against a stored hash. */
export function tokenMatches(token: string, storedHash: string): boolean {
  const a = Buffer.from(hashToken(token))
  const b = Buffer.from(storedHash)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Encode `series` and `token` into a single opaque string (`series:token`). */
export function formatToken(series: string, token: string): string {
  return `${series}:${token}`
}

/** Splits a `series:token` string on the first colon, or returns `null` for malformed input. */
export function parseToken(value: string): { series: string; token: string } | null {
  const sep = value.indexOf(':')
  if (sep <= 0 || sep === value.length - 1) {
    return null
  }
  return { series: value.slice(0, sep), token: value.slice(sep + 1) }
}
