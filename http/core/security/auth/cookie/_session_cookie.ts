import { openJWT, sealJWT, unsealJWT, type OpenedJWT, type SealingSecrets } from '../internal/sealed_jwt.js'

// The cookie scheme's session token: what it is called, and which key it is sealed under. The key is derived per
// scheme name, so two cookie schemes sharing one secret cannot open each other's sessions.
const PURPOSE = 'session+jwt'

const info = (scheme: string) => `caffeine:cookie:${PURPOSE}:${scheme}`

export function sealSession(
  payload: Record<string, unknown>,
  secret: SealingSecrets,
  scheme: string,
  exp: number,
): Promise<string> {
  return sealJWT(payload, PURPOSE, secret, info(scheme), exp)
}

export function unsealSession<T>(cookie: string, secret: SealingSecrets, scheme: string): Promise<T> {
  return unsealJWT<T>(cookie, PURPOSE, secret, info(scheme))
}

export function openSession<T>(cookie: string, secret: SealingSecrets, scheme: string): Promise<OpenedJWT<T>> {
  return openJWT<T>(cookie, PURPOSE, secret, info(scheme))
}

// With a session store the cookie carries only the key of the stored session. It is sealed under its own purpose,
// so a session token and a reference never stand in for one another.
const REF_PURPOSE = 'session-ref+jwt'

const refInfo = (scheme: string) => `caffeine:cookie:${REF_PURPOSE}:${scheme}`

export function sealSessionRef(key: string, secret: SealingSecrets, scheme: string, exp: number): Promise<string> {
  return sealJWT({ key }, REF_PURPOSE, secret, refInfo(scheme), exp)
}

/** Opens a reference cookie: the key, when the cookie expires, and whether an older secret opened it. */
export async function openSessionRef(
  cookie: string,
  secret: SealingSecrets,
  scheme: string,
): Promise<{ key: string; exp: number; renew: boolean }> {
  const { claims, exp, renew } = await openJWT<{ key?: unknown }>(cookie, REF_PURPOSE, secret, refInfo(scheme))
  if (typeof claims.key !== 'string' || claims.key.length === 0) {
    throw new TypeError('Session reference cookie is missing its key')
  }

  return { key: claims.key, exp, renew }
}
