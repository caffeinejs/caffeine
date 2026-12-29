/** The credentials an `Authorization` header carries for `scheme`, or `undefined` when it carries none. */
export function parseAuthorizationHeader(header: string | undefined, scheme: string): string | undefined {
  if (header === undefined) {
    return undefined
  }

  // The separator is a single space per the grammar, but leading whitespace is tolerated the way every
  // other header parser does, and the credential itself is trimmed of trailing whitespace.
  const separator = header.indexOf(' ')
  if (separator === -1) {
    return undefined
  }

  // RFC 7235 §2.1: the scheme name is case-insensitive.
  if (header.slice(0, separator).toLowerCase() !== scheme.toLowerCase()) {
    return undefined
  }

  const credentials = header.slice(separator + 1).trim()
  return credentials.length === 0 ? undefined : credentials
}
